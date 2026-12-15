import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { registerInventoryEntry } from "@/server/services/inventory-entry.service";
import { registerPending } from "@/server/services/pending.service";

// --------------------------------------------------------------------------
// Confirmación explícita de bodega (S1-S2).
//
// Reporte de producción: "este pendiente lo deje hace 30 segundo y de una
// aparece en amarillo como si ya hubiese llegado". El pendiente se reservó, al
// nacer, unidades de un lote HISTÓRICO sin procedencia de entrada: la cantidad
// del lote local no es lo bastante fresca para autorizar facturar.
//
// Decisión: "todo pendiente nuevo empieza esperando; solo una entrada o
// confirmación real lo habilita". Este archivo fija ese contrato contra la base
// real: un lote positivo previo NO habilita el pendiente, y recién la entrada
// explícita de bodega lo asigna, reserva su lote y encola el aviso.
// --------------------------------------------------------------------------

let productId = "";
let sellerId = "";

beforeAll(async () => {
  const seller = await prisma.user.create({
    data: { email: `bodega-confirma-${randomUUID()}@test.local`, name: "Vendedora" },
  });
  sellerId = seller.id;

  const product = await prisma.product.create({
    data: {
      orionCode: `ORN-EWC-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      code: `EWC-${Date.now()}`,
      name: "Artrodar 50mg",
      unit: "unidad",
    },
  });
  productId = product.id;
});

// Outbox primero (apunta al vendedor con `onDelete: Restrict`), reservas antes
// que lotes, y el esquema queda VACÍO para los archivos que cuentan filas.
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

/** Lote histórico positivo SIN `inventory_entries` que lo respalde. */
function legacyBatch(quantity: number) {
  return prisma.productBatch.create({
    data: {
      productId,
      batchCode: "SIN LOTE",
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      quantity,
    },
  });
}

function newPending(quantity: number) {
  return registerPending({
    productId,
    quantity,
    promisedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    customerName: "Cliente",
    customerPhone: "3001234567",
    createdById: sellerId,
    idempotencyKey: randomUUID(),
  });
}

function warehouseEntry(quantity: number) {
  return registerInventoryEntry({
    productId,
    quantity,
    batchCode: `L-${randomUUID().slice(0, 8)}`,
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    createdById: null,
    idempotencyKey: randomUUID(),
  });
}

function availabilityEvents(pendingId: string) {
  return prisma.notificationOutbox.findMany({
    where: { aggregateId: pendingId, eventType: { startsWith: "pending.availability." } },
    select: { eventType: true, transitionKey: true },
  });
}

async function reservedFor(pendingId: string): Promise<number> {
  const sum = await prisma.pendingInventoryReservation.aggregate({
    where: { pendingId },
    _sum: { quantity: true },
  });
  return sum._sum.quantity ?? 0;
}

describe("S1 · un pendiente nuevo nace esperando aunque haya stock histórico", () => {
  it("con un lote legado que cubre todo: ESPERANDO, cero reservado, faltante abierto por todo y sin aviso", async () => {
    const batch = await legacyBatch(2);

    const result = await newPending(1);

    const pending = await prisma.pending.findUniqueOrThrow({ where: { id: result.pending.id } });
    expect(pending.availabilityStatus).toBe("ESPERANDO");
    expect(pending.inventoryReadyQuantity).toBe(0);
    expect(pending.reservedInventoryQuantity).toBe(0);
    expect(await reservedFor(pending.id)).toBe(0);

    // El riel existe y pide TODO lo pedido, no un déficit calculado contra el
    // lote histórico.
    expect(result.missingItem).not.toBeNull();
    expect(result.missingItem?.originId).toBe(pending.id);
    expect(result.missingItem?.quantity).toBe(1);
    expect(result.missingItem?.status).toBe("FALTANTE");
    expect(result.sellableStock).toBe(0);
    expect(result.missingQuantity).toBe(1);

    expect(await availabilityEvents(pending.id)).toEqual([]);

    // El lote histórico queda intacto: sigue siendo evidencia, no un reclamo.
    const after = await prisma.productBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(after.quantity).toBe(2);
  });

  it("con un lote legado que cubre una parte: tampoco nace DISPONIBLE_PARCIAL", async () => {
    await legacyBatch(3);

    const result = await newPending(5);

    const pending = await prisma.pending.findUniqueOrThrow({ where: { id: result.pending.id } });
    expect(pending.availabilityStatus).toBe("ESPERANDO");
    expect(pending.inventoryReadyQuantity).toBe(0);
    expect(pending.reservedInventoryQuantity).toBe(0);
    expect(result.missingItem?.quantity).toBe(5);
    expect(await availabilityEvents(pending.id)).toEqual([]);
  });

  it("un reintento con la misma clave sigue esperando y no encola aviso", async () => {
    await legacyBatch(4);
    const input = {
      productId,
      quantity: 2,
      promisedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      customerName: "Cliente",
      customerPhone: "3001234567",
      createdById: sellerId,
      idempotencyKey: randomUUID(),
    };

    const first = await registerPending(input);
    const replay = await registerPending(input);

    expect(replay.replayed).toBe(true);
    expect(replay.pending.id).toBe(first.pending.id);
    expect(replay.sellableStock).toBe(0);
    expect(replay.missingItem?.id).toBe(first.missingItem?.id);
    expect(await prisma.pending.count({ where: { productId } })).toBe(1);
    expect(await prisma.missingItem.count({ where: { productId } })).toBe(1);
    expect(await availabilityEvents(first.pending.id)).toEqual([]);
  });
});

describe("S2 · solo la entrada explícita de bodega lo habilita", () => {
  it("espera hasta la entrada; la entrada asigna, reserva su lote y encola el aviso completo", async () => {
    await legacyBatch(2);
    const result = await newPending(2);

    const before = await prisma.pending.findUniqueOrThrow({ where: { id: result.pending.id } });
    expect(before.availabilityStatus).toBe("ESPERANDO");
    expect(await availabilityEvents(before.id)).toEqual([]);

    const { entry } = await warehouseEntry(2);
    const entryRow = await prisma.inventoryEntry.findUniqueOrThrow({
      where: { id: entry.id },
      select: { productBatchId: true },
    });

    const after = await prisma.pending.findUniqueOrThrow({ where: { id: result.pending.id } });
    expect(after.availabilityStatus).toBe("DISPONIBLE_COMPLETO");
    expect(after.inventoryReadyQuantity).toBe(2);
    expect(after.reservedInventoryQuantity).toBe(2);

    // La reserva sale del lote de ESA entrada, nunca del histórico.
    const reservations = await prisma.pendingInventoryReservation.findMany({
      where: { pendingId: after.id },
    });
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.batchId).toBe(entryRow.productBatchId);
    expect(reservations[0]?.quantity).toBe(2);

    const allocations = await prisma.inventoryAllocation.findMany({
      where: { pendingId: after.id },
    });
    expect(
      allocations.reduce((total: number, a: { quantity: number }) => total + a.quantity, 0),
    ).toBe(2);
    expect(
      allocations.every((a: { missingItemId: string }) => a.missingItemId === result.missingItem?.id),
    ).toBe(true);

    const events = await availabilityEvents(after.id);
    expect(events).toEqual([
      { eventType: "pending.availability.full", transitionKey: "DISPONIBLE_COMPLETO" },
    ]);
  });

  it("una entrada parcial lo deja DISPONIBLE_PARCIAL con un solo aviso parcial", async () => {
    await legacyBatch(10);
    const result = await newPending(5);

    await warehouseEntry(2);

    const after = await prisma.pending.findUniqueOrThrow({ where: { id: result.pending.id } });
    expect(after.availabilityStatus).toBe("DISPONIBLE_PARCIAL");
    expect(after.inventoryReadyQuantity).toBe(2);
    expect(after.reservedInventoryQuantity).toBe(2);
    expect(await availabilityEvents(after.id)).toEqual([
      { eventType: "pending.availability.partial", transitionKey: "DISPONIBLE_PARCIAL" },
    ]);
  });
});
