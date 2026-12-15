import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the Prisma singleton — we verify $transaction is called once.
const { prismaMock, tx } = vi.hoisted(() => {
  const tx = {
    productBatch: { upsert: vi.fn(), update: vi.fn() },
    inventoryEntry: { create: vi.fn() },
    inventoryAllocation: { create: vi.fn() },
    missingItem: { update: vi.fn(), findUnique: vi.fn() },
    pending: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn() },
    // La entrada exige que el producto tenga SKU antes de escribir nada. El
    // doble responde uno identificado por defecto: estos casos vienen a probar
    // la transacción, no la identidad, que tiene su propia prueba en PostgreSQL.
    product: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
  };
  const prismaMock = {
    $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  };
  return { prismaMock, tx };
});

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaMock }));

// Mock the repositories so we assert their calls through the tx client
// rather than re-testing Prisma internals here.
vi.mock("@/server/repositories/product-batch.repository", () => ({
  reserveBatchForPending: vi.fn(),
  upsertBatchQuantity: vi.fn(),
  lockBatchForEntry: vi.fn(),
}));
vi.mock("@/server/repositories/inventory-entry.repository", () => ({
  createInventoryEntry: vi.fn(),
  findInventoryEntryByIdempotencyKey: vi.fn(),
  listInventoryEntries: vi.fn(),
}));
vi.mock("@/server/repositories/missing-item.repository", () => ({
  closeMissingItemsByEntry: vi.fn(),
  listArrivedMissingItems: vi.fn(),
}));
vi.mock("@/server/repositories/product.repository", () => ({
  lockProductForEntry: vi.fn(),
}));
vi.mock("@/server/repositories/missing-report.repository", () => ({
  markReportsReceivedByMissingItemIds: vi.fn(),
}));
vi.mock("@/server/services/notification-outbox.service", () => ({
  enqueuePendingAvailabilityNotification: vi.fn().mockResolvedValue({ id: "outbox-1" }),
}));

import { lockProductForEntry } from "@/server/repositories/product.repository";
import {
  lockBatchForEntry,
  reserveBatchForPending,
  upsertBatchQuantity,
} from "@/server/repositories/product-batch.repository";
import {
  createInventoryEntry,
  findInventoryEntryByIdempotencyKey,
  listInventoryEntries,
} from "@/server/repositories/inventory-entry.repository";
import { closeMissingItemsByEntry } from "@/server/repositories/missing-item.repository";
import { markReportsReceivedByMissingItemIds } from "@/server/repositories/missing-report.repository";
import {
  BatchExpiryConflictError,
  IdempotencyPayloadConflictError,
  LaboratoryEvidenceConflictError,
  MissingItemTargetError,
  registerInventoryEntry,
  getInventoryEntries,
} from "./inventory-entry.service";

const BASE_INPUT = {
  productId: "prod_1",
  quantity: 10,
  batchCode: "LOTE-001",
  expiresAt: new Date("2027-01-01T05:00:00.000Z"),
  note: "Nota de prueba",
  createdById: "user_1",
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$transaction.mockImplementation(
    (fn: (client: typeof tx) => unknown) => fn(tx),
  );
  // Producto identificado por defecto: sin SKU la entrada se rechaza antes de
  // escribir, y estos casos vienen a probar la transacción. La lectura va
  // BLOQUEADA (`FOR UPDATE`): es la misma que valida las versiones declaradas.
  vi.mocked(lockProductForEntry).mockResolvedValue({
    id: "prod_1",
    name: "Acetaminofén",
    orionCode: "ORN-1",
    unit: "caja",
    identityVersion: 0,
    catalogVersion: 0,
  });
  vi.mocked(upsertBatchQuantity).mockResolvedValue({ id: "batch_1" } as never);
  // Por defecto el lote no existe todavía: la entrada lo crea.
  vi.mocked(lockBatchForEntry).mockResolvedValue(null);
  vi.mocked(createInventoryEntry).mockResolvedValue({ id: "entry_1" } as never);
  vi.mocked(findInventoryEntryByIdempotencyKey).mockResolvedValue(null);
  vi.mocked(closeMissingItemsByEntry).mockResolvedValue(["m1", "m2"]);
  vi.mocked(markReportsReceivedByMissingItemIds).mockResolvedValue(2);
  tx.$queryRaw.mockResolvedValue([]);
  // enqueuePendingAvailabilityNotification reads the pending to find its owner.
  tx.pending.findUnique.mockResolvedValue({ id: "pending-1", createdById: "user_1" });
});

describe("registerInventoryEntry", () => {
  it("runs both writes inside a single $transaction call", async () => {
    await registerInventoryEntry(BASE_INPUT);

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(upsertBatchQuantity).toHaveBeenCalledTimes(1);
    expect(createInventoryEntry).toHaveBeenCalledTimes(1);
  });

  it("passes the tx client to upsertBatchQuantity (not the prisma singleton)", async () => {
    await registerInventoryEntry(BASE_INPUT);

    const upsertCall = vi.mocked(upsertBatchQuantity).mock.calls[0]!;
    // First arg must be the tx object passed by $transaction callback
    expect(upsertCall[0]).toBe(tx);
  });

  it("passes the tx client to createInventoryEntry (not the prisma singleton)", async () => {
    await registerInventoryEntry(BASE_INPUT);

    const createCall = vi.mocked(createInventoryEntry).mock.calls[0]!;
    expect(createCall[0]).toBe(tx);
  });

  it("passes correct batchCode, expiresAt, quantity, productId to upsertBatchQuantity", async () => {
    await registerInventoryEntry(BASE_INPUT);

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        productId: "prod_1",
        batchCode: "LOTE-001",
        expiresAt: BASE_INPUT.expiresAt,
        quantity: 10,
      }),
    );
  });

  it("passes correct productId, quantity, note, createdById to createInventoryEntry", async () => {
    await registerInventoryEntry(BASE_INPUT);

    expect(createInventoryEntry).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        productId: "prod_1",
        quantity: 10,
        note: "Nota de prueba",
        createdById: "user_1",
      }),
    );
  });

  it("if upsertBatchQuantity throws, the error propagates (full rollback)", async () => {
    vi.mocked(upsertBatchQuantity).mockRejectedValue(new Error("db down"));

    await expect(registerInventoryEntry(BASE_INPUT)).rejects.toThrow("db down");

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("returns an object with the created entry id and closedMissingCount", async () => {
    const result = await registerInventoryEntry(BASE_INPUT);

    expect(result.entry).toEqual({ id: "entry_1" });
    expect(result.closedMissingCount).toBe(2); // mock returns ["m1", "m2"]
  });

  it("calls closeMissingItemsByEntry inside the SAME $transaction (slice 2 wired)", async () => {
    await registerInventoryEntry(BASE_INPUT);

    // All three repo calls must happen inside the single $transaction callback
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(upsertBatchQuantity).toHaveBeenCalledTimes(1);
    expect(createInventoryEntry).toHaveBeenCalledTimes(1);
    expect(closeMissingItemsByEntry).toHaveBeenCalledTimes(1);
    expect(markReportsReceivedByMissingItemIds).toHaveBeenCalledWith(tx, ["m1", "m2"]);
  });

  it("passes the tx client to closeMissingItemsByEntry (not the prisma singleton)", async () => {
    await registerInventoryEntry(BASE_INPUT);

    const closeCall = vi.mocked(closeMissingItemsByEntry).mock.calls[0]!;
    expect(closeCall[0]).toBe(tx);
  });

  it("passes correct productId and quantity to closeMissingItemsByEntry", async () => {
    await registerInventoryEntry(BASE_INPUT);

    expect(closeMissingItemsByEntry).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        productId: "prod_1",
        availableQuantity: 10,
      }),
    );
  });

  it("returns closedMissingCount=0 when no items were closed", async () => {
    vi.mocked(closeMissingItemsByEntry).mockResolvedValue([]);

    const result = await registerInventoryEntry(BASE_INPUT);

    expect(result.closedMissingCount).toBe(0);
  });

  it("returns the existing entry for a retry with the same idempotency key", async () => {
    vi.mocked(findInventoryEntryByIdempotencyKey).mockResolvedValue({ id: "entry_existing" } as never);
    const result = await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "key-1" });
    expect(result).toEqual(expect.objectContaining({ entry: { id: "entry_existing" }, idempotent: true }));
    expect(createInventoryEntry).not.toHaveBeenCalled();
  });

  it("rejects a reused idempotency key when the normalized note changes", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "key-note" });
    const requestFingerprint = vi.mocked(createInventoryEntry).mock.calls[0]![1].requestFingerprint;
    vi.mocked(findInventoryEntryByIdempotencyKey).mockResolvedValue({
      id: "entry_existing",
      requestFingerprint,
    } as never);

    await expect(registerInventoryEntry({
      ...BASE_INPUT,
      note: "Otra nota",
      idempotencyKey: "key-note",
    })).rejects.toBeInstanceOf(IdempotencyPayloadConflictError);
  });

  it("recovers the winning entry when concurrent inserts race on the unique key", async () => {
    vi.mocked(findInventoryEntryByIdempotencyKey)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "entry_winner" } as never);
    vi.mocked(createInventoryEntry).mockRejectedValue({ code: "P2002" });
    const result = await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "key-race" });
    expect(result).toEqual(expect.objectContaining({ entry: { id: "entry_winner" }, idempotent: true }));
  });

  it("creates independent entries for distinct idempotency keys", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "key-a" });
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "key-b" });
    expect(createInventoryEntry).toHaveBeenCalledTimes(2);
  });

  it("allocates a partial entry FIFO and advances the linked Pending availability", async () => {
    tx.$queryRaw.mockResolvedValue([{ id: "missing-1", quantity: 10, receivedQuantity: 0, originId: "pending-1" }]);
    tx.pending.findUniqueOrThrow.mockResolvedValue({ quantity: 10, inventoryReadyQuantity: 4, reservedInventoryQuantity: 4 });
    await registerInventoryEntry({ ...BASE_INPUT, quantity: 6, idempotencyKey: "fifo-6" });
    expect(tx.inventoryAllocation.create).toHaveBeenCalledWith({ data: { inventoryEntryId: "entry_1", missingItemId: "missing-1", pendingId: "pending-1", quantity: 6 } });
    expect(tx.pending.update).toHaveBeenCalledWith({ where: { id: "pending-1" }, data: { inventoryReadyQuantity: 10, reservedInventoryQuantity: 10, availabilityStatus: "DISPONIBLE_COMPLETO" } });
    expect(reserveBatchForPending).toHaveBeenCalledWith(tx, "pending-1", "batch_1", 6);
  });

  it("marks reports received only after their MissingItem is fully received", async () => {
    // Cada recepción hace DOS lecturas crudas, en este orden: el candado de los
    // pendientes de origen y, después, el de sus faltantes.
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: "pending-1" }])
      .mockResolvedValueOnce([
        { id: "missing-partial", quantity: 10, orderedQuantity: null, receivedQuantity: 0, originId: "pending-1" },
      ])
      .mockResolvedValueOnce([{ id: "pending-2" }])
      .mockResolvedValueOnce([
        { id: "missing-full", quantity: 4, orderedQuantity: null, receivedQuantity: 0, originId: "pending-2" },
      ]);
    tx.pending.findUniqueOrThrow
      .mockResolvedValueOnce({ quantity: 10, inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 })
      .mockResolvedValueOnce({ quantity: 4, inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 });

    await registerInventoryEntry({ ...BASE_INPUT, quantity: 6, idempotencyKey: "partial-report" });
    await registerInventoryEntry({ ...BASE_INPUT, quantity: 4, idempotencyKey: "full-report" });

    // Un parcial NO toca el status (D10): el ítem sigue siendo lo que era. Antes
    // pasaba a EN_BODEGA, que significa otra cosa —"recepción intentada, no
    // confirmada", lo que escribe `markMissingItemArrived`— y le daba dos
    // sentidos al mismo valor.
    expect(tx.missingItem.update).toHaveBeenNthCalledWith(1, {
      where: { id: "missing-partial" },
      data: { receivedQuantity: 6 },
    });
    expect(markReportsReceivedByMissingItemIds).toHaveBeenNthCalledWith(1, tx, []);
    expect(markReportsReceivedByMissingItemIds).toHaveBeenNthCalledWith(2, tx, ["missing-full"]);
  });

  it("keeps FIFO allocations reserved instead of leaving them globally sellable", async () => {
    tx.$queryRaw.mockResolvedValue([
      { id: "missing-1", quantity: 4, receivedQuantity: 0, originId: "pending-1" },
      { id: "missing-2", quantity: 6, receivedQuantity: 0, originId: "pending-2" },
    ]);
    tx.pending.findUniqueOrThrow
      .mockResolvedValueOnce({ quantity: 4, inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 })
      .mockResolvedValueOnce({ quantity: 6, inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 });

    await registerInventoryEntry({ ...BASE_INPUT, quantity: 10, idempotencyKey: "fifo-all" });

    expect(reserveBatchForPending).toHaveBeenCalledTimes(2);
    expect(tx.inventoryAllocation.create).toHaveBeenCalledTimes(2);
  });

  it("enqueues a notification when a pending becomes DISPONIBLE_COMPLETO", async () => {
    const { enqueuePendingAvailabilityNotification } = await import("@/server/services/notification-outbox.service");
    tx.$queryRaw.mockResolvedValue([{ id: "missing-1", quantity: 10, receivedQuantity: 0, originId: "pending-1" }]);
    tx.pending.findUniqueOrThrow.mockResolvedValue({ quantity: 10, inventoryReadyQuantity: 4, reservedInventoryQuantity: 4 });

    await registerInventoryEntry({ ...BASE_INPUT, quantity: 6, idempotencyKey: "notify-full" });

    expect(enqueuePendingAvailabilityNotification).toHaveBeenCalledWith(
      { pendingId: "pending-1", availabilityStatus: "DISPONIBLE_COMPLETO" },
      tx,
    );
  });

  it("enqueues DISPONIBLE_PARCIAL when the pending is not yet fully available", async () => {
    const { enqueuePendingAvailabilityNotification } = await import("@/server/services/notification-outbox.service");
    tx.$queryRaw.mockResolvedValue([{ id: "missing-1", quantity: 10, receivedQuantity: 0, originId: "pending-1" }]);
    tx.pending.findUniqueOrThrow.mockResolvedValue({ quantity: 10, inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 });

    await registerInventoryEntry({ ...BASE_INPUT, quantity: 3, idempotencyKey: "notify-partial" });

    expect(enqueuePendingAvailabilityNotification).toHaveBeenCalledWith(
      { pendingId: "pending-1", availabilityStatus: "DISPONIBLE_PARCIAL" },
      tx,
    );
  });

  // Un faltante INFORMATIVO (`originId` nulo) no tiene a nadie esperando: la
  // entrada no le reparte unidades. Si el candidato lo incluyera, uno viejo de
  // estantería se quedaba con lo que un cliente ya estaba esperando.
  it("el reparto FIFO solo toma faltantes ligados a una venta", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "solo-ventas" });

    const sqls = tx.$queryRaw.mock.calls.map((call) => (call[0] as readonly string[]).join("?"));
    // Los candidatos: solo pendientes de faltantes ligados a una venta.
    const origins = sqls.find((text) => text.startsWith("SELECT p.id FROM pendings"));
    expect(origins).toMatch(/m\."originId" IS NOT NULL/);
    // El reparto: solo faltantes de esos pendientes ya bloqueados.
    const missing = sqls.find((text) => text.startsWith("SELECT id, quantity"));
    expect(missing).toMatch(/"originId" = ANY\(/);
  });

  // Orden de candados: productos → lotes → pendientes → faltantes. Los
  // pendientes de origen se bloquean ANTES que los faltantes; al revés, una
  // corrección que cambia el producto (pendiente → faltante) formaba un ciclo.
  it("bloquea los pendientes de origen antes que sus faltantes", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "orden-candados" });

    const sqls = tx.$queryRaw.mock.calls.map((call) => (call[0] as readonly string[]).join("?"));
    const pendingsAt = sqls.findIndex((text) => /FROM pendings[\s\S]*FOR UPDATE/.test(text));
    const missingAt = sqls.findIndex((text) => text.startsWith("SELECT id, quantity") && text.includes("FOR UPDATE"));
    expect(pendingsAt).toBeGreaterThanOrEqual(0);
    expect(missingAt).toBeGreaterThan(pendingsAt);
  });
});

// --------------------------------------------------------------------------
// Laboratorio RECIBIDO (evidencia física observada al recibir el lote).
//
// La regla es de una pieza: la evidencia observada no se pisa ni se preserva en
// silencio. NULL no es un valor en conflicto, es AUSENCIA de evidencia — por eso
// un lote histórico sin laboratorio acepta la primera observación que llegue.
// Dos valores distintos y no nulos SÍ son un conflicto, y ahí la entrada entera
// se rechaza: es más barato que alguien corrija una carga que descubrir meses
// después que el lote dice un laboratorio que nadie recibió.
// --------------------------------------------------------------------------
describe("registerInventoryEntry · laboratorio recibido", () => {
  it("escribe el laboratorio observado cuando el lote todavía no existe", async () => {
    await registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "lab-nuevo",
      receivedLaboratoryId: "lab_mk",
    });

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ receivedLaboratoryId: "lab_mk" }),
    );
  });

  it("acepta la primera evidencia sobre un lote histórico sin laboratorio", async () => {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt: BASE_INPUT.expiresAt,
      receivedLaboratoryId: null,
      receivedLaboratoryName: null,
    });

    await registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "lab-legacy",
      receivedLaboratoryId: "lab_mk",
    });

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ receivedLaboratoryId: "lab_mk" }),
    );
  });

  it("acepta una recepción repetida del MISMO laboratorio", async () => {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt: BASE_INPUT.expiresAt,
      receivedLaboratoryId: "lab_mk",
      receivedLaboratoryName: "MK",
    });

    await expect(registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "lab-mismo",
      receivedLaboratoryId: "lab_mk",
    })).resolves.toEqual(expect.objectContaining({ idempotent: false }));

    expect(upsertBatchQuantity).toHaveBeenCalledTimes(1);
  });

  it("RECHAZA la entrada cuando el lote ya fue recibido con otro laboratorio", async () => {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt: BASE_INPUT.expiresAt,
      receivedLaboratoryId: "lab_mk",
      receivedLaboratoryName: "MK",
    });

    await expect(registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "lab-conflicto",
      receivedLaboratoryId: "lab_genfar",
    })).rejects.toBeInstanceOf(LaboratoryEvidenceConflictError);
  });

  it("no escribe NADA cuando rechaza el conflicto", async () => {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt: BASE_INPUT.expiresAt,
      receivedLaboratoryId: "lab_mk",
      receivedLaboratoryName: "MK",
    });

    await expect(registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "lab-conflicto-sin-escritura",
      receivedLaboratoryId: "lab_genfar",
    })).rejects.toBeInstanceOf(LaboratoryEvidenceConflictError);

    expect(upsertBatchQuantity).not.toHaveBeenCalled();
    expect(createInventoryEntry).not.toHaveBeenCalled();
  });

  it("expone el NOMBRE del laboratorio en conflicto, nunca su id", async () => {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt: BASE_INPUT.expiresAt,
      receivedLaboratoryId: "lab_mk",
      receivedLaboratoryName: "MK",
    });

    let error: unknown;
    try {
      await registerInventoryEntry({
        ...BASE_INPUT,
        idempotencyKey: "lab-conflicto-nombre",
        receivedLaboratoryId: "lab_genfar",
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(LaboratoryEvidenceConflictError);
    // El narrowing es del test, no un cast: si el error no fuera del tipo
    // esperado, la afirmación de arriba ya habría fallado.
    const conflict = error as LaboratoryEvidenceConflictError;
    expect(conflict.existingLaboratoryName).toBe("MK");
    expect(conflict.batchCode).toBe(BASE_INPUT.batchCode);
    expect(`${conflict.message} ${conflict.batchCode} ${conflict.existingLaboratoryName}`)
      .not.toContain("lab_mk");
  });

  it("una entrada SIN laboratorio no toca la evidencia ya observada del lote", async () => {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt: BASE_INPUT.expiresAt,
      receivedLaboratoryId: "lab_mk",
      receivedLaboratoryName: "MK",
    });

    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "lab-ausente" });

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.not.objectContaining({ receivedLaboratoryId: expect.anything() }),
    );
  });

  // ------------------------------------------------------------------------
  // Compatibilidad del fingerprint.
  //
  // El fingerprint se compara contra el que quedó GUARDADO cuando la entrada se
  // creó. Si el campo nuevo entrara siempre al JSON, un reintento que cruce el
  // despliegue compararía contra un fingerprint viejo y fallaría por conflicto
  // de payload sin que nadie haya cambiado nada. Por eso la clave se omite
  // cuando no hay laboratorio: la huella de esas entradas no se mueve.
  // ------------------------------------------------------------------------
  it("no cambia el fingerprint de una entrada sin laboratorio", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "fp-sin-lab" });
    const fingerprint = vi.mocked(createInventoryEntry).mock.calls[0]![1].requestFingerprint;

    expect(fingerprint).not.toContain("receivedLaboratoryId");
    expect(fingerprint).toBe(JSON.stringify({
      productId: BASE_INPUT.productId,
      quantity: BASE_INPUT.quantity,
      batchCode: BASE_INPUT.batchCode,
      expiresAt: BASE_INPUT.expiresAt.toISOString(),
      note: BASE_INPUT.note,
      createdById: BASE_INPUT.createdById,
    }));
  });

  it("distingue en el fingerprint dos entradas con laboratorios distintos", async () => {
    await registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "fp-lab-a",
      receivedLaboratoryId: "lab_mk",
    });
    const first = vi.mocked(createInventoryEntry).mock.calls[0]![1].requestFingerprint;

    vi.mocked(findInventoryEntryByIdempotencyKey).mockResolvedValue({
      id: "entry_existing",
      requestFingerprint: first,
    } as never);

    await expect(registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "fp-lab-a",
      receivedLaboratoryId: "lab_genfar",
    })).rejects.toBeInstanceOf(IdempotencyPayloadConflictError);
  });

  it("un reintento idéntico con laboratorio devuelve la entrada ya creada", async () => {
    await registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "fp-retry",
      receivedLaboratoryId: "lab_mk",
    });
    const fingerprint = vi.mocked(createInventoryEntry).mock.calls[0]![1].requestFingerprint;

    vi.mocked(findInventoryEntryByIdempotencyKey).mockResolvedValue({
      id: "entry_existing",
      requestFingerprint: fingerprint,
    } as never);

    await expect(registerInventoryEntry({
      ...BASE_INPUT,
      idempotencyKey: "fp-retry",
      receivedLaboratoryId: "lab_mk",
    })).resolves.toEqual(expect.objectContaining({
      entry: { id: "entry_existing", requestFingerprint: fingerprint },
      idempotent: true,
    }));
  });
});

// --------------------------------------------------------------------------
// La entrada lanzada desde UNA fila de Abastecimiento va a ESA fila.
//
// El formulario viaja con el `missingItemId` de la fila que bodega eligió. Antes
// el servidor lo ignoraba y repartía FIFO: el faltante más viejo del producto
// —de otro cliente— se quedaba con las unidades y el elegido seguía esperando.
// Ahora el elegido se valida bajo candado y recibe; si no se puede recibir, la
// entrada entera se rechaza y la transacción no deja nada escrito.
//
// Secuencia de lecturas del camino dirigido: la fila elegida sin candado (para
// saber qué pendiente bloquear), el pendiente con FOR UPDATE y, después, el
// faltante con FOR UPDATE — el mismo orden de candados que el reparto FIFO.
// --------------------------------------------------------------------------
describe("registerInventoryEntry · faltante elegido en Abastecimiento", () => {
  const TARGETED = { ...BASE_INPUT, quantity: 3, idempotencyKey: "target-1", missingItemId: "missing-target" };

  function targetRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "missing-target",
      productId: "prod_1",
      originId: "pending-target",
      status: "PEDIDO",
      quantity: 3,
      orderedQuantity: null,
      receivedQuantity: 0,
      ...overrides,
    };
  }

  function arrange(options: {
    unlocked?: Record<string, unknown> | null;
    pending?: Record<string, unknown> | null;
    locked?: Record<string, unknown> | null;
  } = {}) {
    const unlocked = options.unlocked === undefined ? targetRow() : options.unlocked;
    tx.missingItem.findUnique.mockResolvedValue(unlocked);
    // `clearAllMocks` no vacía las respuestas `Once` que un rechazo temprano no
    // consumió: sin este reset se filtrarían al caso siguiente.
    tx.$queryRaw.mockReset();
    tx.$queryRaw.mockResolvedValue([]);
    tx.$queryRaw
      .mockResolvedValueOnce(
        options.pending === null ? [] : [{ id: "pending-target", status: "PENDIENTE", ...options.pending }],
      )
      .mockResolvedValueOnce(options.locked === null ? [] : [targetRow(options.locked ?? {})]);
    tx.pending.findUniqueOrThrow.mockResolvedValue({ quantity: 3, inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 });
  }

  async function rejection(input = TARGETED): Promise<MissingItemTargetError> {
    const error = await registerInventoryEntry(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MissingItemTargetError);
    expect(tx.inventoryAllocation.create).not.toHaveBeenCalled();
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(reserveBatchForPending).not.toHaveBeenCalled();
    return error as MissingItemTargetError;
  }

  it("asigna al faltante elegido, no al más viejo del producto", async () => {
    arrange();

    const result = await registerInventoryEntry(TARGETED);

    expect(result.allocatedMissingCount).toBe(1);
    expect(tx.inventoryAllocation.create).toHaveBeenCalledOnce();
    expect(tx.inventoryAllocation.create).toHaveBeenCalledWith({ data: {
      inventoryEntryId: "entry_1", missingItemId: "missing-target", pendingId: "pending-target", quantity: 3,
    }});
    expect(reserveBatchForPending).toHaveBeenCalledWith(tx, "pending-target", "batch_1", 3);
    // Ninguna lectura FIFO por producto: el reparto no buscó otros candidatos.
    const sqls = tx.$queryRaw.mock.calls.map((call) => (call[0] as readonly string[]).join("?"));
    expect(sqls.some((text) => text.includes("m.\"productId\" ="))).toBe(false);
    expect(sqls.some((text) => text.includes("ANY("))).toBe(false);
  });

  it("el sobrante queda vendible: con faltante elegido no hay reparto FIFO", async () => {
    arrange();

    const result = await registerInventoryEntry({ ...TARGETED, quantity: 5 });

    expect(result.allocatedMissingCount).toBe(1);
    expect(tx.inventoryAllocation.create).toHaveBeenCalledOnce();
    expect(tx.inventoryAllocation.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      missingItemId: "missing-target", quantity: 3,
    })});
    expect(markReportsReceivedByMissingItemIds).toHaveBeenCalledWith(tx, ["missing-target"]);
  });

  it("bloquea el pendiente del faltante elegido antes que el faltante", async () => {
    arrange();

    await registerInventoryEntry(TARGETED);

    const sqls = tx.$queryRaw.mock.calls.map((call) => (call[0] as readonly string[]).join("?"));
    const pendingAt = sqls.findIndex((text) => /FROM pendings[\s\S]*FOR UPDATE/.test(text));
    const missingAt = sqls.findIndex((text) => /FROM missing_items[\s\S]*FOR UPDATE/.test(text));
    expect(pendingAt).toBeGreaterThanOrEqual(0);
    expect(missingAt).toBeGreaterThan(pendingAt);
  });

  it("RECHAZA un faltante que no existe", async () => {
    arrange({ unlocked: null });

    expect((await rejection()).reason).toBe("not_found");
  });

  it("RECHAZA un faltante informativo (sin pendiente de cliente)", async () => {
    arrange({ unlocked: targetRow({ originId: null }) });

    expect((await rejection()).reason).toBe("informational");
  });

  it("RECHAZA un faltante de OTRO producto", async () => {
    arrange({ unlocked: targetRow({ productId: "prod_otro" }) });

    expect((await rejection()).reason).toBe("product_mismatch");
  });

  it.each(["RECIBIDO", "CANCELADO"])("RECHAZA un faltante %s", async (status) => {
    arrange({ locked: { status } });

    expect((await rejection()).reason).toBe("closed");
  });

  it("RECHAZA un faltante que se cerró mientras se esperaba el candado", async () => {
    // Sin candado se leyó abierto; bajo candado, una corrección ya lo canceló.
    arrange({ locked: { status: "CANCELADO" } });

    expect((await rejection()).reason).toBe("closed");
  });

  it.each(["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"])(
    "RECHAZA un faltante abierto cuyo pendiente ya está %s (vencido)",
    async (status) => {
      arrange({ pending: { status } });

      expect((await rejection()).reason).toBe("stale");
    },
  );

  it("RECHAZA un faltante abierto sin cantidad por recibir (vencido)", async () => {
    arrange({ locked: { receivedQuantity: 3 } });

    expect((await rejection()).reason).toBe("stale");
  });

  it("el rechazo no expone el id interno en el mensaje", async () => {
    arrange({ unlocked: null });

    const error = await rejection();
    expect(error.message).not.toContain("missing-target");
    expect(error.missingItemId).toBe("missing-target");
  });

  it("sin faltante elegido conserva el reparto FIFO por producto", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "fifo-sin-objetivo" });

    expect(tx.missingItem.findUnique).not.toHaveBeenCalled();
    const sqls = tx.$queryRaw.mock.calls.map((call) => (call[0] as readonly string[]).join("?"));
    expect(sqls.some((text) => text.startsWith("SELECT p.id FROM pendings p WHERE p.id IN"))).toBe(true);
  });

  it("un faltante elegido nunca toma el camino heredado, aunque falte la clave", async () => {
    arrange();
    const { idempotencyKey: _sinClave, ...sinClave } = TARGETED;

    await registerInventoryEntry(sinClave);

    expect(closeMissingItemsByEntry).not.toHaveBeenCalled();
    expect(tx.inventoryAllocation.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      missingItemId: "missing-target",
    })});
  });

  it("el faltante elegido entra en el fingerprint; sin él la huella no cambia", async () => {
    arrange();
    await registerInventoryEntry(TARGETED);
    const targeted = vi.mocked(createInventoryEntry).mock.calls[0]![1].requestFingerprint;
    expect(targeted).toContain("missing-target");

    vi.mocked(findInventoryEntryByIdempotencyKey).mockResolvedValue({
      id: "entry_existing",
      requestFingerprint: targeted,
    } as never);
    await expect(registerInventoryEntry({ ...TARGETED, missingItemId: "otro-faltante" }))
      .rejects.toBeInstanceOf(IdempotencyPayloadConflictError);
  });
});

describe("getInventoryEntries", () => {
  it("delegates to listInventoryEntries with cursor params", async () => {
    const fakePaginated = { items: [], nextCursor: null };
    vi.mocked(listInventoryEntries).mockResolvedValue(fakePaginated);

    const result = await getInventoryEntries({ cursor: "abc" });

    expect(listInventoryEntries).toHaveBeenCalledWith({ cursor: "abc" });
    expect(result).toEqual(fakePaginated);
  });
});

// --------------------------------------------------------------------------
// El lote y el vencimiento son OPCIONALES, y ninguno de los dos se inventa.
//
// Dos reglas, y las dos se deciden bajo el mismo candado sobre el par
// `(productId, batchCode)`:
//
//   1. Sin número de lote, el código lo DERIVA el sistema y lleva el
//      vencimiento adentro. Dos cajas sin lote con fechas distintas son dos
//      lotes distintos.
//   2. Un lote REAL que ya está registrado con un vencimiento no acepta otro.
//      No lo hereda, no lo pisa: rechaza la entrada entera.
// --------------------------------------------------------------------------
describe("registerInventoryEntry · sin lote y sin vencimiento", () => {
  const SIN_LOTE = { ...BASE_INPUT, batchCode: undefined };

  it("sin lote informado, deriva el código reservado con la fecha adentro", async () => {
    await registerInventoryEntry({ ...SIN_LOTE, idempotencyKey: "der-fecha" });

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ batchCode: "SIN LOTE 2027-01-01" }),
    );
  });

  it("sin lote y sin vencimiento, deriva la forma pelada y guarda null", async () => {
    await registerInventoryEntry({
      ...SIN_LOTE,
      expiresAt: null,
      idempotencyKey: "der-pelada",
    });

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ batchCode: "SIN LOTE", expiresAt: null }),
    );
  });

  // Una cadena vacía no es un lote llamado "": es la ausencia de lote. Un
  // llamador programático puede mandarla aunque el formulario ya la normalice.
  it("trata la cadena vacía como ausencia de lote", async () => {
    await registerInventoryEntry({
      ...BASE_INPUT,
      batchCode: "",
      idempotencyKey: "der-vacia",
    });

    expect(upsertBatchQuantity).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ batchCode: "SIN LOTE 2027-01-01" }),
    );
  });

  it("el lote se busca bajo candado con el código YA derivado", async () => {
    await registerInventoryEntry({ ...SIN_LOTE, idempotencyKey: "der-candado" });

    expect(lockBatchForEntry).toHaveBeenCalledWith(tx, {
      productId: BASE_INPUT.productId,
      batchCode: "SIN LOTE 2027-01-01",
    });
  });

  // El candado se tomaba solo cuando la recepción informaba un laboratorio. La
  // regla del vencimiento aplica a TODA entrada, así que ahora se toma siempre:
  // sin eso, dos recepciones simultáneas del mismo lote nuevo pasarían las dos.
  it("toma el candado incluso sin laboratorio informado", async () => {
    await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "candado-sin-lab" });

    expect(lockBatchForEntry).toHaveBeenCalledOnce();
  });
});

describe("registerInventoryEntry · conflicto de vencimiento", () => {
  const OTRA_FECHA = new Date("2027-06-15T05:00:00.000Z");

  function loteRegistradoCon(expiresAt: Date | null) {
    vi.mocked(lockBatchForEntry).mockResolvedValue({
      id: "batch_1",
      expiresAt,
      receivedLaboratoryId: null,
      receivedLaboratoryName: null,
    });
  }

  it("RECHAZA el mismo lote con otra fecha", async () => {
    loteRegistradoCon(OTRA_FECHA);

    await expect(
      registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "venc-distinto" }),
    ).rejects.toBeInstanceOf(BatchExpiryConflictError);
  });

  it("RECHAZA pasar de una fecha conocida a ninguna", async () => {
    loteRegistradoCon(OTRA_FECHA);

    await expect(
      registerInventoryEntry({
        ...BASE_INPUT,
        expiresAt: null,
        idempotencyKey: "venc-a-nada",
      }),
    ).rejects.toBeInstanceOf(BatchExpiryConflictError);
  });

  it("RECHAZA pasar de ninguna fecha a una conocida", async () => {
    loteRegistradoCon(null);

    await expect(
      registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "nada-a-venc" }),
    ).rejects.toBeInstanceOf(BatchExpiryConflictError);
  });

  it("no escribe NADA cuando rechaza el conflicto", async () => {
    loteRegistradoCon(OTRA_FECHA);

    await expect(
      registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "venc-sin-escritura" }),
    ).rejects.toBeInstanceOf(BatchExpiryConflictError);

    expect(upsertBatchQuantity).not.toHaveBeenCalled();
    expect(createInventoryEntry).not.toHaveBeenCalled();
  });

  it("expone el CÓDIGO de lote y la fecha registrada, nunca un id", async () => {
    loteRegistradoCon(OTRA_FECHA);

    let error: unknown;
    try {
      await registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "venc-mensaje" });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(BatchExpiryConflictError);
    const conflict = error as BatchExpiryConflictError;
    expect(conflict.batchCode).toBe(BASE_INPUT.batchCode);
    expect(conflict.existingExpiresAt).toEqual(OTRA_FECHA);
    expect(`${conflict.message} ${conflict.batchCode}`).not.toContain("batch_1");
  });

  it("la MISMA fecha suma cantidad sobre la misma fila", async () => {
    loteRegistradoCon(BASE_INPUT.expiresAt);

    await expect(
      registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "venc-igual" }),
    ).resolves.toEqual(expect.objectContaining({ idempotent: false }));

    expect(upsertBatchQuantity).toHaveBeenCalledOnce();
  });

  // Las filas viejas quedaron guardadas con hora: el formulario pedía
  // `datetime-local` hasta el 2026-10-04. Comparar instantes rechazaría una
  // recepción legítima del mismo lote por una hora que nadie eligió.
  it("el MISMO día con otra hora no es un conflicto", async () => {
    loteRegistradoCon(new Date("2027-01-01T15:00:00.000Z")); // 10:00 Bogotá

    await expect(
      registerInventoryEntry({ ...BASE_INPUT, idempotencyKey: "venc-misma-fecha-otra-hora" }),
    ).resolves.toEqual(expect.objectContaining({ idempotent: false }));
  });

  it("dos lotes SIN vencimiento son el mismo vencimiento", async () => {
    loteRegistradoCon(null);

    await expect(
      registerInventoryEntry({
        ...BASE_INPUT,
        batchCode: undefined,
        expiresAt: null,
        idempotencyKey: "venc-ambos-nulos",
      }),
    ).resolves.toEqual(expect.objectContaining({ idempotent: false }));
  });
});
