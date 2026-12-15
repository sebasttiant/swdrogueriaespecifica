import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { markMissingItemArrived } from "@/server/repositories/missing-item.repository";
import {
  markReportsArrivedAtWarehouse,
  MissingReportResolveConflictError,
} from "@/server/services/missing-report.service";
import {
  countPendingReception,
  listPendingReception,
} from "@/server/services/pending-reception.service";

// --------------------------------------------------------------------------
// La llegada física: PEDIDO → EN_BODEGA.
//
// La transición es un compare-and-set: se escribe SOLO si la fila sigue en un
// estado admitido. Eso es lo que hace que dos personas descargando el mismo
// pedido no produzcan dos llegadas — la segunda ve `count === 0` y sabe que
// llegó tarde.
//
// Solo se recibe lo que nació de un pendiente (`originId`). Un faltante
// informativo —estantería, manual, reporte del vendedor— nunca se recibe, así
// que "ya llegó" lo rechaza aunque esté PEDIDO y aunque se invoque directo.
//
// Y lo que NO hace importa igual: no crea inventario y no avisa al vendedor.
// "Llegó a bodega" no es "disponible para entregar": eso lo da el registro de
// la entrada, con lote y cantidad real. Notificar antes mandaría al vendedor a
// llamar a un cliente que va a venir a buscar algo que el sistema no tiene.
// --------------------------------------------------------------------------

let productId = "";
let vendedorId = "";
let bodegaId = "";
const RUN = randomUUID().slice(0, 6);

beforeAll(async () => {
  const product = await prisma.product.create({
    data: { code: `ARR-${Date.now()}`, name: `Ibuprofeno ${RUN}`, unit: "caja" },
  });
  productId = product.id;
  const vendedor = await prisma.user.create({
    data: { email: `v-${randomUUID()}@t.local`, name: "Vendedora" },
  });
  vendedorId = vendedor.id;
  const bodega = await prisma.user.create({
    data: { email: `b-${randomUUID()}@t.local`, name: "Bodega", role: "BODEGA" },
  });
  bodegaId = bodega.id;
});

afterEach(async () => {
  await prisma.missingReport.deleteMany({ where: { reporterId: vendedorId } });
  await prisma.missingItem.deleteMany({ where: { productId } });
  await prisma.pending.deleteMany({ where: { productId } });
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.deleteMany({ where: { id: { in: [vendedorId, bodegaId] } } });
});

type Estado = "FALTANTE" | "PEDIDO" | "EN_BODEGA" | "RECIBIDO" | "CANCELADO";

async function nuevoFaltante(
  status: Estado,
  opciones: { conPendiente?: boolean } = {},
): Promise<string> {
  let originId: string | undefined;
  if (opciones.conPendiente) {
    const pending = await prisma.pending.create({
      data: {
        productId,
        quantity: 5,
        promisedAt: new Date("2026-09-01T15:00:00Z"),
        createdById: vendedorId,
        availabilityStatus: "ESPERANDO",
      },
    });
    originId = pending.id;
  }
  const item = await prisma.missingItem.create({
    data: {
      productId,
      quantity: 5,
      status,
      orderedAt: status === "PEDIDO" ? new Date() : null,
      ...(originId ? { originId } : {}),
    },
  });
  return item.id;
}

const marcar = (id: string) =>
  prisma.$transaction((tx) =>
    markMissingItemArrived(tx, { id, arrivedById: bodegaId, arrivedAt: new Date() }),
  );

describe("markMissingItemArrived · la transición", () => {
  // Lo que nació de un pendiente se recibe desde PEDIDO y también desde
  // FALTANTE: el cliente ya lo pidió (regla del 29-08-2026).
  it.each(["PEDIDO", "FALTANTE"] as const)(
    "mueve un faltante de pendiente de %s a EN_BODEGA, firma quién recibió y avanza el pendiente",
    async (estado) => {
      const id = await nuevoFaltante(estado, { conPendiente: true });

      expect(await marcar(id)).toBe(1);

      const fila = await prisma.missingItem.findUniqueOrThrow({ where: { id } });
      expect(fila.status).toBe("EN_BODEGA");
      expect(fila.arrivedById).toBe(bodegaId);
      expect(fila.arrivedAt).not.toBeNull();
      const pending = await prisma.pending.findUniqueOrThrow({
        where: { id: fila.originId! },
      });
      expect(pending.availabilityStatus).toBe("LLEGO_BODEGA");
    },
  );

  // Un faltante informativo nunca se recibe: ni siquiera PEDIDO. Sin esta
  // guarda, llamar a la acción directo saltaba la regla de negocio.
  it("rechaza un faltante informativo PEDIDO sin escribir nada", async () => {
    const id = await nuevoFaltante("PEDIDO");

    expect(await marcar(id)).toBe(0);

    const fila = await prisma.missingItem.findUniqueOrThrow({ where: { id } });
    expect(fila.status).toBe("PEDIDO");
    expect(fila.arrivedAt).toBeNull();
    expect(fila.arrivedById).toBeNull();
  });

  // Volver a recibir lo ya recibido, o recibir lo cancelado, son operaciones
  // sin sentido y el CAS las rechaza sin escribir — también para lo que nació
  // de un pendiente, que es lo único que se puede recibir.
  it.each(["EN_BODEGA", "RECIBIDO", "CANCELADO"] as const)(
    "rechaza desde %s sin tocar la fila",
    async (estado) => {
      const id = await nuevoFaltante(estado, { conPendiente: true });

      expect(await marcar(id)).toBe(0);
      expect(
        (await prisma.missingItem.findUniqueOrThrow({ where: { id } })).status,
      ).toBe(estado);
    },
  );
});

// --------------------------------------------------------------------------
// S4 · Abastecimiento después de «Ya llegó».
//
// La fila marcada EN_BODEGA es TRABAJO de bodega hasta que se carga la
// entrada: tiene que seguir en la cola (y en su contador) con `hasArrived`.
// Lo que la saca es el fin del pedido —entregado, cancelado, cierre parcial—,
// no la llegada. Y el agotado conserva su significado de siempre: sigue en la
// cola de trabajo y solo sale del modo alerta (`overdueOnly`).
// --------------------------------------------------------------------------
describe("Abastecimiento · visibilidad tras «Ya llegó» (S4)", () => {
  const VENCIDO = new Date("2026-09-01T15:00:00Z");
  const AHORA = new Date("2026-09-02T15:00:00Z");

  async function fila(missingItemId: string, params?: { overdueOnly?: boolean }) {
    const cola = await listPendingReception({ ...params, now: AHORA });
    return cola.find((c) => c.id === missingItemId);
  }

  async function originDe(missingItemId: string): Promise<string> {
    const { originId } = await prisma.missingItem.findUniqueOrThrow({
      where: { id: missingItemId },
    });
    return originId!;
  }

  it("EN_BODEGA tras «Ya llegó» sigue listado, marcado como llegado y contado", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
    expect(await marcar(id)).toBe(1);

    const enCola = await fila(id);
    expect(enCola, "la fila EN_BODEGA desapareció de Abastecimiento").toBeDefined();
    expect(enCola!.hasArrived).toBe(true);
    expect(enCola!.arrivedByName).toBe("Bodega");
    expect(enCola!.outstandingQuantity).toBe(5);
    expect(await countPendingReception()).toBe(1);
  });

  it.each(["FALTANTE", "PEDIDO"] as const)(
    "%s sigue listado y todavía sin llegar",
    async (estado) => {
      const id = await nuevoFaltante(estado, { conPendiente: true });

      const enCola = await fila(id);
      expect(enCola).toBeDefined();
      expect(enCola!.hasArrived).toBe(false);
      expect(await countPendingReception()).toBe(1);
    },
  );

  it.each(["RECIBIDO", "CANCELADO"] as const)(
    "un riel %s no se lista",
    async (estado) => {
      const id = await nuevoFaltante(estado, { conPendiente: true });

      expect(await fila(id)).toBeUndefined();
      expect(await countPendingReception()).toBe(0);
    },
  );

  it.each(["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"] as const)(
    "un EN_BODEGA cuyo pendiente quedó %s sale de la cola",
    async (terminal) => {
      const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
      await marcar(id);
      await prisma.pending.update({
        where: { id: await originDe(id) },
        data: { status: terminal },
      });

      expect(await fila(id)).toBeUndefined();
      expect(await countPendingReception()).toBe(0);
    },
  );

  // AGOTADO vive en dos columnas (`purchaseStatus` hoy, `status` legado). En
  // la cola de trabajo NO cierra la puerta: si la caja aparece, bodega la
  // tiene que poder cargar. Solo sale del modo alerta.
  it.each([
    ["purchaseStatus", { purchaseStatus: "AGOTADO" as const }],
    ["status legado", { status: "AGOTADO" as const }],
  ])("agotado por %s: EN_BODEGA sigue en la cola y sale solo del modo alerta", async (_, data) => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
    await marcar(id);
    await prisma.pending.update({ where: { id: await originDe(id) }, data });

    expect((await fila(id))?.hasArrived).toBe(true);
    expect(await countPendingReception()).toBe(1);
    expect(await fila(id, { overdueOnly: true })).toBeUndefined();
  });

  it("control del modo alerta: un EN_BODEGA vencido NO agotado sí aparece", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
    await marcar(id);
    expect((await prisma.pending.findUniqueOrThrow({ where: { id: await originDe(id) } })).promisedAt)
      .toEqual(VENCIDO);

    expect((await fila(id, { overdueOnly: true }))?.hasArrived).toBe(true);
  });
});

describe("markMissingItemArrived · lo que NO hace", () => {
  it("no crea inventario", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });

    await marcar(id);

    const item = await prisma.missingItem.findUniqueOrThrow({ where: { id } });
    expect(item.receivedQuantity).toBe(0);
    expect(await prisma.productBatch.count({ where: { productId } })).toBe(0);
  });

  // LLEGO_BODEGA no es disponibilidad: el vendedor se entera de que la caja
  // está en el local, no de que puede entregarla.
  it("avanza el pendiente a LLEGO_BODEGA, no a disponible", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });

    await marcar(id);

    const { originId } = await prisma.missingItem.findUniqueOrThrow({ where: { id } });
    const pending = await prisma.pending.findUniqueOrThrow({
      where: { id: originId! },
    });
    expect(pending.availabilityStatus).toBe("LLEGO_BODEGA");
    expect(pending.inventoryReadyQuantity).toBe(0);
  });

  it("NO encola aviso de llegada al vendedor", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
    const { originId } = await prisma.missingItem.findUniqueOrThrow({ where: { id } });

    await marcar(id);

    expect(
      await prisma.notificationOutbox.count({
        where: { aggregateType: "Pending", aggregateId: originId! },
      }),
    ).toBe(0);
  });
});

// --------------------------------------------------------------------------
// Concurrencia REAL, con barreras.
//
// `Promise.all` no demuestra nada por sí solo: nada garantiza que las dos
// transacciones se solapen. Acá la segunda no arranca hasta que la primera
// escribió, y la primera no confirma hasta que la segunda ya lo intentó. Sin
// esas dos barreras la prueba pasa aunque el compare-and-set no exista.
// --------------------------------------------------------------------------
function barrera(): { esperar: Promise<void>; abrir: () => void } {
  let abrir!: () => void;
  const esperar = new Promise<void>((r) => { abrir = r; });
  return { esperar, abrir };
}

describe("markMissingItemArrived · dos personas descargando el mismo pedido", () => {
  it("solo una gana; la otra recibe conflicto", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
    const primeraEscribio = barrera();
    const segundaIntento = barrera();
    const orden: string[] = [];

    const primera = prisma.$transaction(async (tx) => {
      const count = await markMissingItemArrived(tx, {
        id, arrivedById: bodegaId, arrivedAt: new Date(),
      });
      orden.push("A escribió");
      primeraEscribio.abrir();
      // No confirma hasta que B ya intentó: sin esta barrera A podría terminar
      // antes de que B arranque, y no se probaría el solapamiento.
      await segundaIntento.esperar;
      return count;
    });

    const segunda = (async () => {
      await primeraEscribio.esperar;
      return prisma.$transaction(async (tx) => {
        orden.push("B intenta");
        segundaIntento.abrir();
        const count = await markMissingItemArrived(tx, {
          id, arrivedById: bodegaId, arrivedAt: new Date(),
        });
        orden.push("B resolvió");
        return count;
      });
    })();

    const [a, b] = await Promise.all([primera, segunda]);

    // Una escribe, la otra no. Cuál gana no importa; que solo gane una, sí.
    expect([a, b].filter((n) => n === 1)).toHaveLength(1);
    expect([a, b].filter((n) => n === 0)).toHaveLength(1);
    expect(orden.indexOf("A escribió")).toBeLessThan(orden.indexOf("B resolvió"));
    expect(
      (await prisma.missingItem.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("EN_BODEGA");
  });

  it("una segunda llamada secuencial tampoco duplica", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });

    expect(await marcar(id)).toBe(1);
    expect(await marcar(id)).toBe(0);

    const fila = await prisma.missingItem.findUniqueOrThrow({ where: { id } });
    expect(fila.status).toBe("EN_BODEGA");
  });
});

// --------------------------------------------------------------------------
// Compras resuelve un grupo de reportes del vendedor como "en bodega".
//
// Los reportes siempre enlazan un faltante informativo, así que la llegada del
// faltante se rechaza y la transacción Serializable deshace TODO: también el
// cambio de los reportes, que se escribe antes. Si no, "Mis reportes" pasaría
// de "Pedido" a "En bodega" con el faltante todavía PEDIDO.
// --------------------------------------------------------------------------
describe("markReportsArrivedAtWarehouse · reportes enlazados a un faltante", () => {
  const normalizedName = `ibuprofeno ${RUN.toLowerCase()}`;

  async function grupoPedido(missingItemId: string): Promise<void> {
    await prisma.missingReport.createMany({
      data: [1, 2].map(() => ({
        rawName: `Ibuprofeno ${RUN}`,
        normalizedName,
        reporterId: vendedorId,
        status: "ORDERED" as const,
        linkedProductId: productId,
        linkedMissingItemId: missingItemId,
        resolvedById: bodegaId,
        resolvedAt: new Date(),
      })),
    });
  }

  it("rechaza con conflicto y no escribe nada si el faltante es informativo", async () => {
    const id = await nuevoFaltante("PEDIDO");
    await grupoPedido(id);

    await expect(
      markReportsArrivedAtWarehouse({ normalizedName, userId: bodegaId }),
    ).rejects.toBeInstanceOf(MissingReportResolveConflictError);

    const reportes = await prisma.missingReport.findMany({ where: { normalizedName } });
    expect(reportes).toHaveLength(2);
    for (const reporte of reportes) {
      expect(reporte.status).toBe("ORDERED");
      expect(reporte.arrivedAt).toBeNull();
      expect(reporte.arrivedById).toBeNull();
    }
    const fila = await prisma.missingItem.findUniqueOrThrow({ where: { id } });
    expect(fila.status).toBe("PEDIDO");
    expect(fila.arrivedAt).toBeNull();
    expect(fila.arrivedById).toBeNull();
  });

  // Control del armado: con el MISMO grupo, si el faltante enlazado sí se puede
  // recibir, el servicio confirma. Sin esto, el rechazo de arriba podría venir
  // de un grupo mal armado y no de la guarda.
  it("control: con un faltante recibible el mismo grupo sí llega a bodega", async () => {
    const id = await nuevoFaltante("PEDIDO", { conPendiente: true });
    await grupoPedido(id);

    const result = await markReportsArrivedAtWarehouse({ normalizedName, userId: bodegaId });

    expect(result.resolved).toBe(2);
    const reportes = await prisma.missingReport.findMany({ where: { normalizedName } });
    expect(reportes.every((reporte) => reporte.status === "EN_BODEGA")).toBe(true);
    expect(
      (await prisma.missingItem.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("EN_BODEGA");
  });
});
