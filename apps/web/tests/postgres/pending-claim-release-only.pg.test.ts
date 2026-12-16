import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { adjustBatchQuantity } from "@/server/services/inventory-adjustment.service";
import { registerInventoryEntry } from "@/server/services/inventory-entry.service";
import { invoicePending, registerPending } from "@/server/services/pending.service";

// --------------------------------------------------------------------------
// S8 — "pero entonces como corregimos esos que no le diero nnada en bodega es
// no solo que pase en los proximos es que no vuelva a psar".
//
// `reconcilePendingClaimsForProduct` (ajustes de inventario, reparación de
// invariantes, herramienta `reconcile-pending-claims`) SOLO recorta o libera
// reservas que el estante ya no sostiene. Nunca reclama stock histórico para
// un pendiente que espera, nunca sube lo listo/reservado ni la disponibilidad,
// y nunca encola `pending.availability.*`. La única vía que habilita un
// pendiente es una entrada explícita de bodega (S2).
// --------------------------------------------------------------------------

let productId = "";
let sellerId = "";

beforeAll(async () => {
  const seller = await prisma.user.create({
    data: { email: `release-only-${randomUUID()}@test.local`, name: "Vendedora" },
  });
  sellerId = seller.id;
  const product = await prisma.product.create({
    data: {
      orionCode: `ORN-RO-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      code: `RO-${Date.now()}`,
      name: "Velbienne",
      unit: "unidad",
    },
  });
  productId = product.id;
});

afterEach(async () => {
  const pendings = await prisma.pending.findMany({ where: { productId }, select: { id: true } });
  const pendingIds = pendings.map((row) => row.id);
  const batches = await prisma.productBatch.findMany({ where: { productId }, select: { id: true } });
  const batchIds = batches.map((row) => row.id);
  await prisma.notificationOutbox.deleteMany({ where: { recipientId: sellerId } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...pendingIds, ...batchIds] } } });
  await prisma.auditLog.deleteMany({ where: { userId: sellerId } });
  await prisma.operationalCommand.deleteMany({ where: { actorId: sellerId } });
  await prisma.pendingInventoryReservation.deleteMany({ where: { batch: { productId } } });
  await prisma.inventoryAllocation.deleteMany({ where: { missingItem: { productId } } });
  await prisma.missingItem.deleteMany({ where: { productId } });
  await prisma.inventoryEntry.deleteMany({ where: { productId } });
  await prisma.productBatch.deleteMany({ where: { productId } });
  await prisma.pendingDelivery.deleteMany({ where: { pending: { productId } } });
  await prisma.pending.deleteMany({ where: { productId } });
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.deleteMany({ where: { id: sellerId } });
});

const YEAR = 365 * 24 * 60 * 60 * 1000;

/** Lote histórico positivo SIN `inventory_entries` que lo respalde. */
function legacyBatch(quantity: number) {
  return prisma.productBatch.create({
    data: {
      productId,
      batchCode: `SIN LOTE ${randomUUID().slice(0, 6)}`,
      expiresAt: new Date(Date.now() + YEAR),
      quantity,
    },
  });
}

async function newPending(quantity: number) {
  const result = await registerPending({
    productId,
    quantity,
    promisedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    customerName: "Cliente",
    customerPhone: "3001234567",
    createdById: sellerId,
    idempotencyKey: randomUUID(),
  });
  return result.pending.id;
}

/** Entrada explícita de bodega: la única vía que reserva un lote (S2). */
async function warehouseEntry(quantity: number) {
  // Expira ANTES que el lote histórico: si una reconstrucción FEFO moviera
  // reservas, este lote seguiría primero; el histórico solo se usaría para
  // reemplazar lo que el ajuste quite.
  await registerInventoryEntry({
    productId,
    quantity,
    batchCode: `L-${randomUUID().slice(0, 8)}`,
    expiresAt: new Date(Date.now() + YEAR / 2),
    createdById: null,
    idempotencyKey: randomUUID(),
  });
  const entry = await prisma.inventoryEntry.findFirstOrThrow({
    where: { productId },
    orderBy: { createdAt: "desc" },
    select: { productBatchId: true },
  });
  return entry.productBatchId!;
}

function adjust(batchId: string, targetQuantity: number) {
  return adjustBatchQuantity({
    batchId,
    actorId: sellerId,
    targetQuantity,
    reason: "CONTEO_FISICO",
    note: null,
    idempotencyKey: randomUUID(),
  });
}

function availabilityEvents(pendingId: string) {
  return prisma.notificationOutbox.findMany({
    where: { aggregateId: pendingId, eventType: { startsWith: "pending.availability." } },
    select: { eventType: true },
  });
}

async function liveReserved(where: { pendingId?: string; batchId?: string }) {
  const sum = await prisma.pendingInventoryReservation.aggregate({ where, _sum: { quantity: true } });
  return sum._sum.quantity ?? 0;
}

function stateOf(pendingId: string) {
  return prisma.pending.findUniqueOrThrow({
    where: { id: pendingId },
    select: { inventoryReadyQuantity: true, reservedInventoryQuantity: true, availabilityStatus: true },
  });
}

/**
 * Conservación: ningún lote queda con más reservado que su cantidad física, y
 * el contador de cada pendiente abierto es exactamente su reserva viva.
 */
async function expectConservation() {
  const batches = await prisma.productBatch.findMany({ where: { productId } });
  for (const batch of batches) {
    expect(await liveReserved({ batchId: batch.id })).toBeLessThanOrEqual(batch.quantity);
  }
  const pendings = await prisma.pending.findMany({
    where: { productId, status: { notIn: ["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"] } },
  });
  for (const pending of pendings) {
    expect(pending.reservedInventoryQuantity).toBe(await liveReserved({ pendingId: pending.id }));
    expect(pending.inventoryReadyQuantity).toBe(pending.deliveredQuantity + pending.reservedInventoryQuantity);
  }
}

describe("S8 · un ajuste positivo no habilita un pendiente que espera", () => {
  it("sigue ESPERANDO con listo/reservado 0, faltante abierto por todo y sin aviso", async () => {
    const legacy = await legacyBatch(2);
    const pendingId = await newPending(3);

    const result = await adjust(legacy.id, 10);

    expect(result.quantityAfter).toBe(10);
    expect(result.clampedPendingIds).toEqual([]);
    expect(await stateOf(pendingId)).toEqual({
      inventoryReadyQuantity: 0,
      reservedInventoryQuantity: 0,
      availabilityStatus: "ESPERANDO",
    });
    expect(await liveReserved({ pendingId })).toBe(0);
    expect(await availabilityEvents(pendingId)).toEqual([]);
    const missing = await prisma.missingItem.findFirstOrThrow({ where: { originId: pendingId } });
    expect(missing.status).toBe("FALTANTE");
    expect(missing.quantity - missing.receivedQuantity).toBe(3);
    await expectConservation();
  });
});

describe("S8 · un ajuste negativo en otro lote tampoco reclama stock histórico", () => {
  it("un pendiente facturado sin stock que espera no sube a DISPONIBLE ni se avisa", async () => {
    await legacyBatch(10);
    const other = await legacyBatch(4);
    const pendingId = await newPending(5);
    await expect(
      invoicePending({
        id: pendingId,
        actorId: sellerId,
        scope: "own",
        quantity: 3,
        expectedInvoicedQuantity: 0,
        allowWithoutStock: true,
      }),
    ).resolves.toEqual({ mode: "WITHOUT_STOCK" });

    await adjust(other.id, 1);

    expect(await stateOf(pendingId)).toEqual({
      inventoryReadyQuantity: 0,
      reservedInventoryQuantity: 0,
      availabilityStatus: "ESPERANDO",
    });
    expect(await liveReserved({ pendingId })).toBe(0);
    expect(await availabilityEvents(pendingId)).toEqual([]);
    await expectConservation();
  });

  it("si el lote de la entrada baja, la reserva se recorta y NO se muda a un lote histórico", async () => {
    const legacy = await legacyBatch(5);
    const pendingId = await newPending(2);
    const entryBatchId = await warehouseEntry(2);
    expect(await stateOf(pendingId)).toMatchObject({ availabilityStatus: "DISPONIBLE_COMPLETO" });
    const eventsAfterEntry = await availabilityEvents(pendingId);

    const result = await adjust(entryBatchId, 0);

    expect(result.clampedPendingIds).toEqual([pendingId]);
    expect(await stateOf(pendingId)).toEqual({
      inventoryReadyQuantity: 0,
      reservedInventoryQuantity: 0,
      availabilityStatus: "ESPERANDO",
    });
    expect(await liveReserved({ batchId: legacy.id })).toBe(0);
    expect(await liveReserved({ pendingId })).toBe(0);
    // El histórico no se toca y no hay aviso nuevo.
    expect((await prisma.productBatch.findUniqueOrThrow({ where: { id: legacy.id } })).quantity).toBe(5);
    expect(await availabilityEvents(pendingId)).toEqual(eventsAfterEntry);
    // Vuelve a Abastecimiento por lo que falta.
    const open = await prisma.missingItem.findFirstOrThrow({
      where: { originId: pendingId, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
    });
    expect(open.quantity - open.receivedQuantity).toBe(2);
    await expectConservation();
  });
});

describe("S8 · regresión: un ajuste negativo sigue liberando la reserva que el estante no sostiene", () => {
  it("recorta a lo físico, deja DISPONIBLE_PARCIAL, sin aviso, y conserva el inventario", async () => {
    const legacy = await legacyBatch(7);
    const pendingId = await newPending(3);
    const entryBatchId = await warehouseEntry(3);
    expect(await liveReserved({ batchId: entryBatchId })).toBe(3);
    const eventsAfterEntry = await availabilityEvents(pendingId);

    const result = await adjust(entryBatchId, 1);

    expect(result.quantityAfter).toBe(1);
    expect(result.clampedPendingIds).toEqual([pendingId]);
    expect(await stateOf(pendingId)).toEqual({
      inventoryReadyQuantity: 1,
      reservedInventoryQuantity: 1,
      availabilityStatus: "DISPONIBLE_PARCIAL",
    });
    expect(await liveReserved({ batchId: entryBatchId })).toBe(1);
    expect(await liveReserved({ batchId: legacy.id })).toBe(0);
    expect((await prisma.productBatch.findUniqueOrThrow({ where: { id: entryBatchId } })).quantity).toBe(1);
    expect((await prisma.productBatch.findUniqueOrThrow({ where: { id: legacy.id } })).quantity).toBe(7);
    expect(await availabilityEvents(pendingId)).toEqual(eventsAfterEntry);
    const open = await prisma.missingItem.findFirstOrThrow({
      where: { originId: pendingId, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
    });
    expect(open.quantity - open.receivedQuantity).toBe(2);
    await expectConservation();
  });

  it("entre dos pendientes respaldados, recorta primero al más nuevo", async () => {
    const olderId = await newPending(2);
    const newerId = await newPending(2);
    const entryBatchId = await warehouseEntry(4);
    expect(await liveReserved({ pendingId: olderId })).toBe(2);
    expect(await liveReserved({ pendingId: newerId })).toBe(2);

    await adjust(entryBatchId, 3);

    expect(await stateOf(olderId)).toMatchObject({ inventoryReadyQuantity: 2, availabilityStatus: "DISPONIBLE_COMPLETO" });
    expect(await stateOf(newerId)).toMatchObject({ inventoryReadyQuantity: 1, availabilityStatus: "DISPONIBLE_PARCIAL" });
    await expectConservation();
  });
});
