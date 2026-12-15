import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { registerInventoryEntry } from "@/server/services/inventory-entry.service";
import { registerPending, updatePending } from "@/server/services/pending.service";
import { getSellableStock } from "@/server/services/product-batch.service";

// --------------------------------------------------------------------------
// Correcting only the quantity of a pending must resize its claim: lowering it
// frees reserved units for other customers, raising it raises the uncovered
// part as a missing item. Before #332 the reservations, the counters and the
// missing item stayed as they were (JD-A-008, JD-B-003).
//
// Explicit warehouse confirmation (S2): a correction is not a warehouse event.
// Raising the quantity never takes units from the shelf — historical batch
// quantity does not authorize invoicing — so the pending keeps only what an
// explicit entry already reserved and waits for the next entry for the rest.
// --------------------------------------------------------------------------

let ownerId = "";
let productId = "";

beforeAll(async () => {
  const stamp = randomUUID().slice(0, 8);
  ownerId = (await prisma.user.create({ data: { email: `qty-${stamp}@test.local`, name: "Gerencia" } })).id;
  productId = (await prisma.product.create({
    data: { orionCode: `QTY${stamp}`, code: `QTY-${stamp}`, name: "Producto", unit: "unidad" },
  })).id;
});

afterEach(async () => {
  await prisma.notificationOutbox.deleteMany({ where: { recipientId: ownerId } });
  await prisma.pendingInventoryReservation.deleteMany({ where: { batch: { productId } } });
  await prisma.inventoryAllocation.deleteMany({ where: { missingItem: { productId } } });
  await prisma.missingItem.deleteMany({ where: { productId } });
  await prisma.inventoryEntry.deleteMany({ where: { productId } });
  await prisma.productBatch.deleteMany({ where: { productId } });
  await prisma.pending.deleteMany({ where: { productId } });
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.deleteMany({ where: { id: ownerId } });
});

async function shelf(quantity: number) {
  return prisma.productBatch.create({
    data: { productId, batchCode: `L-${randomUUID().slice(0, 6)}`, quantity, status: "DISPONIBLE" },
  });
}

async function register(quantity: number, customerName = "Cliente") {
  const { pending } = await registerPending({
    productId,
    quantity,
    promisedAt: new Date(Date.now() + 86_400_000),
    customerName,
    customerPhone: "3001234567",
    createdById: ownerId,
    idempotencyKey: randomUUID(),
  });
  return pending.id;
}

async function changeQuantity(id: string, quantity: number) {
  const current = await prisma.pending.findUniqueOrThrow({ where: { id } });
  return updatePending({
    id,
    productId,
    quantity,
    promisedAt: current.promisedAt,
    protectedFields: { state: "valid", values: { customerName: "Cliente", customerPhone: "3001234567" } },
    manualSellerNameSent: false,
    expectedUpdatedAt: current.updatedAt,
    actorId: "gerencia",
    canManageAll: true,
    canEditAll: true,
    canOrder: true,
  });
}

async function reserved(pendingId: string) {
  const sum = await prisma.pendingInventoryReservation.aggregate({ where: { pendingId }, _sum: { quantity: true } });
  return sum._sum.quantity ?? 0;
}

function explicitEntry(quantity: number) {
  return registerInventoryEntry({
    productId,
    quantity,
    batchCode: `L-${randomUUID().slice(0, 6)}`,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
    createdById: ownerId,
    idempotencyKey: randomUUID(),
  });
}

function availabilityEvents(pendingId: string) {
  return prisma.notificationOutbox.findMany({
    where: { aggregateId: pendingId, eventType: { startsWith: "pending.availability." } },
    select: { transitionKey: true },
    orderBy: { createdAt: "asc" },
  });
}

function openMissing(pendingId: string) {
  return prisma.missingItem.findMany({
    where: { originId: pendingId, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
  });
}

describe("corregir la cantidad de un pendiente", () => {
  it("bajarla libera las unidades reservadas de más", async () => {
    const id = await register(10);
    await explicitEntry(10);
    const covered = await prisma.pending.findUniqueOrThrow({ where: { id } });
    expect(covered.reservedInventoryQuantity).toBe(10);
    expect(await getSellableStock(productId)).toBe(0);

    const result = await changeQuantity(id, 4);

    expect(result.rejection).toBeNull();
    const after = await prisma.pending.findUniqueOrThrow({ where: { id } });
    expect(after.inventoryReadyQuantity).toBe(4);
    expect(after.reservedInventoryQuantity).toBe(4);
    expect(after.availabilityStatus).toBe("DISPONIBLE_COMPLETO");
    expect(await reserved(id)).toBe(4);
    expect(await openMissing(id)).toHaveLength(0);

    // The 6 released units are free again, and the batch keeps its 10.
    expect(await getSellableStock(productId)).toBe(6);
    const batches = await prisma.productBatch.aggregate({ where: { productId }, _sum: { quantity: true } });
    expect(batches._sum.quantity).toBe(10);

    // A new customer still waits for the warehouse: free units are not a claim.
    const other = await register(6, "Otro");
    expect(await reserved(other)).toBe(0);
    expect(await openMissing(other)).toEqual([expect.objectContaining({ quantity: 6 })]);
  });

  it("subirla no toma stock del estante: pide todo lo no cubierto y sigue esperando", async () => {
    const legacy = await shelf(6);
    const id = await register(4);

    const result = await changeQuantity(id, 10);

    expect(result.rejection).toBeNull();
    const after = await prisma.pending.findUniqueOrThrow({ where: { id } });
    expect(after.inventoryReadyQuantity).toBe(0);
    expect(after.reservedInventoryQuantity).toBe(0);
    expect(after.availabilityStatus).toBe("ESPERANDO");
    expect(await reserved(id)).toBe(0);
    const open = await openMissing(id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ quantity: 10, receivedQuantity: 0 });
    expect(await availabilityEvents(id)).toEqual([]);
    expect((await prisma.productBatch.findUniqueOrThrow({ where: { id: legacy.id } })).quantity).toBe(6);
  });

  it("subirla conserva lo reservado por la entrada y no completa con el estante", async () => {
    const id = await register(4);
    await explicitEntry(4);
    await shelf(6);
    expect(await availabilityEvents(id)).toEqual([{ transitionKey: "DISPONIBLE_COMPLETO" }]);

    await changeQuantity(id, 10);

    const after = await prisma.pending.findUniqueOrThrow({ where: { id } });
    expect(after.inventoryReadyQuantity).toBe(4);
    expect(after.reservedInventoryQuantity).toBe(4);
    expect(after.availabilityStatus).toBe("DISPONIBLE_PARCIAL");
    expect(await reserved(id)).toBe(4);
    const open = await openMissing(id);
    expect(open.reduce((total, item) => total + item.quantity - item.receivedQuantity, 0)).toBe(6);
    // No new notice: the correction made nothing newly available.
    expect(await availabilityEvents(id)).toEqual([{ transitionKey: "DISPONIBLE_COMPLETO" }]);

    // Only the next explicit entry covers the rest.
    await explicitEntry(6);
    const completed = await prisma.pending.findUniqueOrThrow({ where: { id } });
    expect(completed.inventoryReadyQuantity).toBe(10);
    expect(completed.availabilityStatus).toBe("DISPONIBLE_COMPLETO");
  });

  it("subirla conserva lo ya recibido del faltante abierto", async () => {
    const id = await register(5);
    await registerInventoryEntry({
      productId,
      quantity: 2,
      batchCode: `L-${randomUUID().slice(0, 6)}`,
      expiresAt: new Date(Date.now() + 365 * 86_400_000),
      createdById: ownerId,
      idempotencyKey: randomUUID(),
    });

    await changeQuantity(id, 8);

    const after = await prisma.pending.findUniqueOrThrow({ where: { id } });
    expect(after.inventoryReadyQuantity).toBe(2);
    expect(await reserved(id)).toBe(2);
    const open = await openMissing(id);
    expect(open).toHaveLength(1);
    expect(open[0]!.receivedQuantity).toBe(2);
    expect(open[0]!.quantity - open[0]!.receivedQuantity).toBe(6);
  });
});
