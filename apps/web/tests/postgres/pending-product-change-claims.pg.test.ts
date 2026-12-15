import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { registerInventoryEntry } from "@/server/services/inventory-entry.service";
import { registerPending, updatePending } from "@/server/services/pending.service";

// --------------------------------------------------------------------------
// Correcting a pending's product must leave it exactly as if it had been
// registered for the new product: it waits for the warehouse, and everything
// still owed becomes a missing item linked to the pending.
//
// Explicit warehouse confirmation (S2): stock already on the new product's
// shelf is NOT reserved. Historical batch quantity does not authorize
// invoicing; only an explicit inventory entry allocates to the new rail.
//
// Before #332 the correction released everything and left the pending in
// ESPERANDO with no reservation and no missing item. Reception only allocates
// to pendings that own an open missing item, so the pending became invisible
// to the warehouse while the seller saw it waiting forever.
// --------------------------------------------------------------------------

let ownerId = "";
let productA = "";
let productB = "";

beforeAll(async () => {
  const stamp = randomUUID().slice(0, 8);
  ownerId = (await prisma.user.create({ data: { email: `chg-${stamp}@test.local`, name: "Gerencia" } })).id;
  productA = (await prisma.product.create({
    data: { orionCode: `CHA${stamp}`, code: `CHA-${stamp}`, name: "Producto A", unit: "unidad" },
  })).id;
  productB = (await prisma.product.create({
    data: { orionCode: `CHB${stamp}`, code: `CHB-${stamp}`, name: "Producto B", unit: "unidad" },
  })).id;
});

afterEach(async () => {
  const products = [productA, productB];
  const pendingIds = (
    await prisma.pending.findMany({
      where: { productId: { in: products } },
      select: { id: true },
    })
  ).map(({ id }) => id);
  await prisma.notificationOutbox.deleteMany({
    where: { aggregateType: "Pending", aggregateId: { in: pendingIds } },
  });
  await prisma.pendingInventoryReservation.deleteMany({ where: { batch: { productId: { in: products } } } });
  await prisma.inventoryAllocation.deleteMany({ where: { missingItem: { productId: { in: products } } } });
  await prisma.missingItem.deleteMany({ where: { productId: { in: products } } });
  await prisma.inventoryEntry.deleteMany({ where: { productId: { in: products } } });
  await prisma.productBatch.deleteMany({ where: { productId: { in: products } } });
  await prisma.pending.deleteMany({ where: { productId: { in: products } } });
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: { in: [productA, productB] } } });
  await prisma.user.deleteMany({ where: { id: ownerId } });
});

async function pendingOnA(quantity: number) {
  const { pending } = await registerPending({
    productId: productA,
    quantity,
    promisedAt: new Date(Date.now() + 86_400_000),
    customerName: "Cliente",
    customerPhone: "3001234567",
    createdById: ownerId,
    idempotencyKey: randomUUID(),
  });
  return prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
}

function changeToB(pending: Awaited<ReturnType<typeof pendingOnA>>) {
  return updatePending({
    id: pending.id,
    productId: productB,
    quantity: pending.quantity,
    promisedAt: pending.promisedAt,
    protectedFields: { state: "valid", values: { customerName: "Cliente", customerPhone: "3001234567" } },
    manualSellerNameSent: false,
    expectedUpdatedAt: pending.updatedAt,
    actorId: "gerencia",
    canManageAll: true,
    canEditAll: true,
    canOrder: true,
  });
}

async function reservedFor(pendingId: string, productId: string) {
  const sum = await prisma.pendingInventoryReservation.aggregate({
    where: { pendingId, batch: { productId } },
    _sum: { quantity: true },
  });
  return sum._sum.quantity ?? 0;
}

function availabilityEvents(pendingId: string) {
  return prisma.notificationOutbox.findMany({
    where: { aggregateId: pendingId, eventType: { startsWith: "pending.availability." } },
    select: { transitionKey: true },
  });
}

function entryOnB(quantity: number) {
  return registerInventoryEntry({
    productId: productB,
    quantity,
    batchCode: `EB-${randomUUID().slice(0, 6)}`,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
    createdById: ownerId,
    idempotencyKey: randomUUID(),
  });
}

describe("corregir el producto de un pendiente", () => {
  it("no toma el stock del estante del producto nuevo: faltante por todo y esperando", async () => {
    await prisma.productBatch.create({
      data: { productId: productB, batchCode: "B-1", quantity: 3, status: "DISPONIBLE" },
    });
    const pending = await pendingOnA(5);

    const result = await changeToB(pending);

    expect(result.rejection).toBeNull();
    const after = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(after.productId).toBe(productB);
    expect(after.inventoryReadyQuantity).toBe(0);
    expect(after.reservedInventoryQuantity).toBe(0);
    expect(after.availabilityStatus).toBe("ESPERANDO");
    expect(await reservedFor(pending.id, productB)).toBe(0);
    expect(await availabilityEvents(pending.id)).toEqual([]);

    const open = await prisma.missingItem.findMany({
      where: { originId: pending.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
    });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ productId: productB, quantity: 5 });
    // The batch keeps its physical total.
    expect((await prisma.productBatch.findFirstOrThrow({ where: { productId: productB } })).quantity).toBe(3);

    // Only an explicit entry of the new product makes it available.
    await entryOnB(5);
    const covered = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(covered.inventoryReadyQuantity).toBe(5);
    expect(covered.availabilityStatus).toBe("DISPONIBLE_COMPLETO");
    expect(await availabilityEvents(pending.id)).toEqual([{ transitionKey: "DISPONIBLE_COMPLETO" }]);
  });

  it("sin stock del producto nuevo queda esperando con un faltante por todo", async () => {
    const pending = await pendingOnA(4);

    await changeToB(pending);

    const after = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(after.inventoryReadyQuantity).toBe(0);
    expect(after.availabilityStatus).toBe("ESPERANDO");
    const open = await prisma.missingItem.findMany({
      where: { originId: pending.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
    });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ productId: productB, quantity: 4 });
  });

  it("con entregas parciales no reserva del estante: faltante por lo que falta entregar", async () => {
    await prisma.productBatch.create({
      data: { productId: productB, batchCode: "B-3", quantity: 3, status: "DISPONIBLE" },
    });
    const created = await prisma.pending.create({
      data: {
        productId: productA,
        quantity: 10,
        promisedAt: new Date(Date.now() + 86_400_000),
        customerName: "Cliente",
        customerPhone: "3001234567",
        createdById: ownerId,
        status: "PARCIAL",
        customerStatus: "FACTURADO",
        invoicedQuantity: 4,
        deliveredQuantity: 4,
        inventoryReadyQuantity: 4,
        reservedInventoryQuantity: 0,
        availabilityStatus: "DISPONIBLE_PARCIAL",
      },
    });

    const result = await changeToB(created);

    expect(result.rejection).toBeNull();
    const after = await prisma.pending.findUniqueOrThrow({ where: { id: created.id } });
    // Delivered units stay counted as ready; nothing new is reserved.
    expect(after.reservedInventoryQuantity).toBe(0);
    expect(after.inventoryReadyQuantity).toBe(4);
    expect(after.availabilityStatus).toBe("DISPONIBLE_PARCIAL");
    expect(await reservedFor(created.id, productB)).toBe(0);
    expect(await availabilityEvents(created.id)).toEqual([]);
    const open = await prisma.missingItem.findMany({
      where: { originId: created.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
    });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ productId: productB, quantity: 6 });
  });

  it("no le quita stock a otro pendiente del producto nuevo", async () => {
    await prisma.productBatch.create({
      data: { productId: productB, batchCode: "B-2", quantity: 2, status: "DISPONIBLE" },
    });
    const { pending: holder } = await registerPending({
      productId: productB,
      quantity: 2,
      promisedAt: new Date(Date.now() + 86_400_000),
      customerName: "Otro",
      customerPhone: "3001234567",
      createdById: ownerId,
      idempotencyKey: randomUUID(),
    });
    // The holder's units come from an explicit entry, not from the shelf.
    await entryOnB(2);
    expect(await reservedFor(holder.id, productB)).toBe(2);
    const pending = await pendingOnA(2);

    await changeToB(pending);

    expect(await reservedFor(holder.id, productB)).toBe(2);
    expect(await reservedFor(pending.id, productB)).toBe(0);
    const after = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(after.inventoryReadyQuantity).toBe(0);
  });
});
