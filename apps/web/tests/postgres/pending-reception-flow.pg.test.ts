import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { markMissingItemArrived } from "@/server/repositories/missing-item.repository";
import { registerInventoryEntry } from "@/server/services/inventory-entry.service";
import {
  countPendingReception,
  listPendingReception,
} from "@/server/services/pending-reception.service";
import { enqueuePendingArrivalNotification } from "@/server/services/notification-outbox.service";
import { registerPending } from "@/server/services/pending.service";

// --------------------------------------------------------------------------
// EL CICLO COMPLETO DE UN PEDIDO DE CLIENTE, contra PostgreSQL real.
//
//   vendedor registra el pendiente        → nace ESPERANDO, riel por todo lo pedido
//   bodega ve el déficit                  → SIN que nadie apriete "Pedido"
//   bodega marca "Ya llegó"               → alerta 1, todavía NO se factura
//   bodega registra la entrada            → asigna, reserva, alerta 2
//   el vendedor factura y entrega
//
// LA REGLA QUE ESTE ARCHIVO PROTEGE: el pendiente NACE SOLICITADO. Cuando el
// vendedor lo registra, el cliente ya pidió el producto. Antes la recepción
// exigía estado PEDIDO —que lo pone gerencia pensando en el proveedor— y por
// eso el pedido de un cliente no le llegaba nunca a bodega.
//
// Va contra la base real porque todo lo que sostiene esto es SQL: el lock
// `FOR UPDATE` sobre los lotes, la asignación FIFO, el índice único del outbox
// que hace idempotentes las alertas.
// --------------------------------------------------------------------------

let productId = "";
let sellerId = "";

beforeAll(async () => {
  const seller = await prisma.user.create({
    data: { email: `recepcion-${randomUUID()}@test.local`, name: "Vendedora" },
  });
  sellerId = seller.id;

  const product = await prisma.product.create({
    data: {
      orionCode: `ORN-RC-${Date.now()}`,
      code: `RC-${Date.now()}`,
      name: "Glucerna 400g",
      unit: "unidad",
    },
  });
  productId = product.id;
});

// El outbox va PRIMERO: sus filas apuntan al vendedor con onDelete Restrict, y
// la suite corre sin paralelismo sobre UNA base — el residuo de acá es la falla
// del archivo siguiente.
afterEach(async () => {
  await prisma.notificationOutbox.deleteMany({ where: { recipientId: sellerId } });
  await prisma.pendingInventoryReservation.deleteMany({ where: { batch: { productId } } });
  await prisma.inventoryAllocation.deleteMany({ where: { missingItem: { productId } } });
  await prisma.missingItem.deleteMany({ where: { productId } });
  await prisma.inventoryEntry.deleteMany({ where: { productId } });
  await prisma.productBatch.deleteMany({ where: { productId } });
  await prisma.pending.deleteMany({ where: { productId } });
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.deleteMany({ where: { id: sellerId } });
});

function nuevoPendiente(quantity: number, customerName = "Cliente") {
  return registerPending({
    productId,
    quantity,
    promisedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    customerName,
    customerPhone: "3001234567",
    createdById: sellerId,
    idempotencyKey: randomUUID(),
  });
}

function entrada(quantity: number) {
  return registerInventoryEntry({
    productId,
    quantity,
    batchCode: `L-${randomUUID().slice(0, 8)}`,
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    createdById: sellerId,
    idempotencyKey: randomUUID(),
  });
}

function marcarLlegada(missingItemId: string, actorId = sellerId) {
  return prisma.$transaction(async (tx) => {
    const count = await markMissingItemArrived(tx, {
      id: missingItemId,
      arrivedById: actorId,
      arrivedAt: new Date(),
    });
    if (count === 0) return 0;
    const fila = await tx.missingItem.findUnique({
      where: { id: missingItemId },
      select: { originId: true },
    });
    if (fila?.originId) await enqueuePendingArrivalNotification(fila.originId, tx);
    return count;
  });
}

function avisos(eventType: string) {
  return prisma.notificationOutbox.count({
    where: { recipientId: sellerId, eventType },
  });
}

// CONFIRMACIÓN EXPLÍCITA DE BODEGA (S1-S2). El stock que ya estaba en el
// estante NO habilita a un pendiente nuevo: la cantidad local no es lo bastante
// fresca para autorizar facturar. El pendiente nace ESPERANDO, pide TODO a
// bodega, y solo la entrada que bodega registra después lo asigna y reserva.
describe("creación con stock previo completo", () => {
  it("nace esperando, no reserva ni descuenta el lote y bodega lo ve; la entrada lo cubre", async () => {
    await entrada(20);
    const lotesAntes = await prisma.productBatch.aggregate({
      where: { productId },
      _sum: { quantity: true },
    });

    const { pending } = await nuevoPendiente(12);
    const fila = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });

    expect(fila.inventoryReadyQuantity).toBe(0);
    expect(fila.reservedInventoryQuantity).toBe(0);
    expect(fila.availabilityStatus).toBe("ESPERANDO");
    const reservaAlNacer = await prisma.pendingInventoryReservation.aggregate({
      where: { pendingId: pending.id },
      _sum: { quantity: true },
    });
    expect(reservaAlNacer._sum.quantity ?? 0).toBe(0);
    // Bodega tiene trabajo: confirmar la mercadería.
    expect(await countPendingReception()).toBe(1);

    await entrada(12);

    const lista = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(lista.inventoryReadyQuantity).toBe(12);
    expect(lista.availabilityStatus).toBe("DISPONIBLE_COMPLETO");
    // El lote NO se descuenta al reservar: el descuento físico es de la
    // entrega. Solo se suma lo que entró. La reserva impide la doble venta sin
    // hacer mentir al inventario.
    const lotesDespues = await prisma.productBatch.aggregate({
      where: { productId },
      _sum: { quantity: true },
    });
    expect(lotesDespues._sum.quantity).toBe((lotesAntes._sum.quantity ?? 0) + 12);
    const reservation = await prisma.pendingInventoryReservation.aggregate({
      where: { pendingId: pending.id },
      _sum: { quantity: true },
    });
    expect(reservation._sum.quantity).toBe(12);
    // Y ya no queda nada para que bodega busque.
    expect(await countPendingReception()).toBe(0);
  });
});

describe("creación con stock previo parcial", () => {
  it("nace pidiendo todo; tras la entrada parcial bodega ve SOLO lo que falta", async () => {
    await entrada(5);
    const { pending } = await nuevoPendiente(12);

    const fila = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(fila.inventoryReadyQuantity).toBe(0);
    expect(fila.availabilityStatus).toBe("ESPERANDO");
    const alNacer = (await listPendingReception()).find((c) => c.pendingId === pending.id);
    expect(alNacer?.outstandingQuantity).toBe(12);
    expect(alNacer?.reservedQuantity).toBe(0);
    expect(alNacer?.requestedQuantity).toBe(12);

    await entrada(5);

    const parcial = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(parcial.inventoryReadyQuantity).toBe(5);
    expect(parcial.availabilityStatus).toBe("DISPONIBLE_PARCIAL");
    const reservation = await prisma.pendingInventoryReservation.aggregate({
      where: { pendingId: pending.id },
      _sum: { quantity: true },
    });
    expect(reservation._sum.quantity).toBe(5);

    const item = (await listPendingReception()).find((c) => c.pendingId === pending.id);
    // Lo que falta CONSEGUIR, no lo que se pidió: mandar a buscar 12 cuando ya
    // hay 5 reservadas la manda a buscar de más.
    expect(item?.outstandingQuantity).toBe(7);
    expect(item?.reservedQuantity).toBe(5);
    expect(item?.requestedQuantity).toBe(12);
  });

  // La concurrencia vive ahora en la frontera explícita: dos entradas
  // simultáneas reparten sus unidades UNA sola vez entre dos pendientes, y el
  // stock previo no se cuenta para ninguno.
  it("dos pendientes no reservan las mismas unidades", async () => {
    await entrada(5);

    await Promise.all([nuevoPendiente(4, "A"), nuevoPendiente(4, "B")]);

    const alNacer = await prisma.pending.aggregate({
      where: { productId },
      _sum: { inventoryReadyQuantity: true },
    });
    expect(alNacer._sum.inventoryReadyQuantity).toBe(0);

    await Promise.all([entrada(3), entrada(2)]);

    const total = await prisma.pending.aggregate({
      where: { productId },
      _sum: { inventoryReadyQuantity: true },
    });
    expect(total._sum.inventoryReadyQuantity).toBe(5);
    const reservado = await prisma.pendingInventoryReservation.aggregate({
      where: { pending: { productId } },
      _sum: { quantity: true },
    });
    expect(reservado._sum.quantity).toBe(5);
  });
});

describe("creación sin stock", () => {
  // EL TEST DE LA REGLA. Sin ninguna acción de gerencia, bodega tiene que ver
  // el pedido: el cliente ya lo pidió.
  it("bodega lo ve SIN que nadie lo marque como pedido", async () => {
    const { pending, missingItem } = await nuevoPendiente(10);

    // El riel nace en FALTANTE: nadie lo compró todavía.
    expect(missingItem?.status).toBe("FALTANTE");

    const cola = await listPendingReception();
    expect(cola.map((c) => c.pendingId)).toContain(pending.id);
    expect(await countPendingReception()).toBe(1);
  });

  it("bodega puede marcar la llegada desde FALTANTE", async () => {
    const { missingItem } = await nuevoPendiente(10);

    expect(await marcarLlegada(missingItem!.id)).toBe(1);

    const fila = await prisma.missingItem.findUniqueOrThrow({
      where: { id: missingItem!.id },
    });
    expect(fila.status).toBe("EN_BODEGA");
    // Auditoría: quién y cuándo.
    expect(fila.arrivedById).toBe(sellerId);
    expect(fila.arrivedAt).not.toBeNull();
  });

  // EL DEFECTO QUE ESTO CORRIGE (detectado el 23/10/2026, confirmado contra la
  // base de producción). Al marcar «Ya llegó» la fila DESAPARECÍA de
  // Abastecimiento: `clientOrderMissingWhere` filtraba por `OPEN_STATUSES`
  // —FALTANTE y PEDIDO— y EN_BODEGA no está ahí.
  //
  // Bodega hacía el gesto y el producto se le evaporaba de la pantalla, sin
  // forma de registrar la entrada desde donde estaba trabajando. No había
  // pérdida de datos —la entrada de inventario lo reconcilia igual, porque la
  // consulta FIFO sí incluye EN_BODEGA— pero sí de vista, y es justamente el
  // trabajo que a bodega todavía le queda por hacer.
  it("el pendiente SIGUE en la cola después de marcar la llegada", async () => {
    const { pending, missingItem } = await nuevoPendiente(10);

    await marcarLlegada(missingItem!.id);

    const cola = await listPendingReception();
    const fila = cola.find((c) => c.pendingId === pending.id);

    expect(fila, "la fila marcada como llegada desapareció de Abastecimiento").toBeDefined();
    // Se distingue de la que todavía no llegó: este flag decide qué gesto
    // ofrece la pantalla —«Ya llegó» o «Registrar entrada»—.
    expect(fila!.hasArrived).toBe(true);
    // El contador de la pestaña tiene que decir lo mismo que la lista, o la
    // pantalla miente sobre cuánto trabajo hay.
    expect(await countPendingReception()).toBe(1);
  });

  it("marcar la llegada NO habilita facturar", async () => {
    const { pending, missingItem } = await nuevoPendiente(10);

    await marcarLlegada(missingItem!.id);

    const fila = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(fila.availabilityStatus).toBe("LLEGO_BODEGA");
    // Cero inventario asignado: la entrada todavía no se cargó.
    expect(fila.inventoryReadyQuantity).toBe(0);
  });
});

describe("las dos alertas", () => {
  it("la llegada emite el aviso de llegada y NINGUNO de disponibilidad", async () => {
    const { missingItem } = await nuevoPendiente(10);

    await marcarLlegada(missingItem!.id);

    expect(await avisos("pending.arrival.warehouse")).toBe(1);
    expect(await avisos("pending.availability.partial")).toBe(0);
    expect(await avisos("pending.availability.full")).toBe(0);
  });

  // IDEMPOTENCIA. La clave de transición es el estado alcanzado, así que
  // repetir la marca o recargar la página no encola un segundo aviso.
  it("repetir la llegada no duplica el aviso", async () => {
    const { missingItem } = await nuevoPendiente(10);

    await marcarLlegada(missingItem!.id);
    await marcarLlegada(missingItem!.id).catch(() => 0);
    await enqueuePendingArrivalNotification(
      (await prisma.missingItem.findUniqueOrThrow({ where: { id: missingItem!.id } }))
        .originId!,
    );

    expect(await avisos("pending.arrival.warehouse")).toBe(1);
  });

  it("la entrada completa emite el aviso de disponibilidad, una sola vez", async () => {
    const { missingItem } = await nuevoPendiente(10);
    await marcarLlegada(missingItem!.id);

    await entrada(10);

    expect(await avisos("pending.availability.full")).toBe(1);
    // Y el de llegada sigue siendo uno: son eventos distintos, no se pisan.
    expect(await avisos("pending.arrival.warehouse")).toBe(1);
  });

  it("una entrada parcial no emite el aviso de disponibilidad completa", async () => {
    const { pending } = await nuevoPendiente(10);

    await entrada(4);

    const fila = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(fila.inventoryReadyQuantity).toBe(4);
    expect(fila.availabilityStatus).toBe("DISPONIBLE_PARCIAL");
    expect(await avisos("pending.availability.full")).toBe(0);
    expect(await avisos("pending.availability.partial")).toBe(1);
  });

  it("el aviso llega a quien creó el pendiente", async () => {
    const { missingItem } = await nuevoPendiente(10);

    await marcarLlegada(missingItem!.id);

    const evento = await prisma.notificationOutbox.findFirstOrThrow({
      where: { eventType: "pending.arrival.warehouse" },
    });
    expect(evento.recipientId).toBe(sellerId);
  });
});

describe("entrada parcial y completa", () => {
  it("la parcial baja el déficit y mantiene el pendiente en la cola", async () => {
    const { pending } = await nuevoPendiente(10);
    expect((await listPendingReception())[0]?.outstandingQuantity).toBe(10);

    await entrada(4);

    const item = (await listPendingReception()).find((c) => c.pendingId === pending.id);
    expect(item?.outstandingQuantity).toBe(6);
    expect(item?.reservedQuantity).toBe(4);
  });

  it("la completa saca el pendiente de la cola de bodega", async () => {
    await nuevoPendiente(10);

    await entrada(10);

    expect(await countPendingReception()).toBe(0);
  });

  it("una entrada repetida con la misma clave no duplica inventario", async () => {
    await nuevoPendiente(10);
    const clave = randomUUID();
    const comun = {
      productId,
      quantity: 6,
      batchCode: "L-IDEM",
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      createdById: sellerId,
      idempotencyKey: clave,
    };

    await registerInventoryEntry(comun);
    await registerInventoryEntry(comun);

    // La entrada física se suma una sola vez y reservarla no altera el conteo
    // del lote. La disponibilidad libre se deriva restando el ledger vivo.
    const entradas = await prisma.inventoryEntry.findMany({ where: { productId } });
    expect(entradas).toHaveLength(1);
    const lote = await prisma.productBatch.findFirstOrThrow({
      where: { productId, batchCode: "L-IDEM" },
    });
    expect(lote.quantity).toBe(6);
    expect(entradas[0]?.productBatchId).toBe(lote.id);

    const reservado = await prisma.pending.aggregate({
      where: { productId },
      _sum: { inventoryReadyQuantity: true },
    });
    expect(reservado._sum.inventoryReadyQuantity).toBe(6);
  });
});

describe("privacidad de la cola de bodega", () => {
  it("no trae nombre, teléfono ni dirección del cliente", async () => {
    await nuevoPendiente(10, "Josefina Pérez");

    const serializado = JSON.stringify(await listPendingReception());

    expect(serializado).not.toContain("Josefina");
    expect(serializado).not.toContain("3001234567");
    expect(serializado).not.toContain("customerName");
  });
});
