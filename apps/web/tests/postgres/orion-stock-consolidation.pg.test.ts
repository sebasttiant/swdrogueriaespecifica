import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AUDIT_ACTIONS } from "@/lib/constants/audit";
import { prisma } from "@/lib/db/prisma";
import { ORION_REPAIR_CONFIRMATIONS } from "@/server/services/orion-code-normalization.service";
import { mergeOrionConflicts } from "@/server/services/orion-conflict-merge.service";

// --------------------------------------------------------------------------
// Consolidación histórica de inventario fragmentado por identidades Orión.
//
// Esta prueba usa PostgreSQL real porque lo que se protege vive en claves
// foráneas y restricciones reales: ProductBatch conserva su id, reservas y
// asignaciones siguen enlazadas, InventoryEntry cambia al mismo producto que su
// lote, y UNIQUE(productId, batchCode) obliga a renombrar solo el SIN LOTE que
// colisiona.
// --------------------------------------------------------------------------

let actorId = "";
let survivorId = "";
let duplicateId = "";
let survivorBatchId = "";
let collidingBatchId = "";
let directBatchId = "";
let pendingId = "";
let missingItemId = "";
let entryId = "";
let reservationId = "";
let allocationId = "";
let closedPendingId = "";
let closedReservationId = "";

async function cleanup(): Promise<void> {
  const productIds = [survivorId, duplicateId].filter(Boolean);
  const batchIds = [survivorBatchId, collidingBatchId, directBatchId].filter(Boolean);
  await prisma.inventoryAllocation.deleteMany({ where: { id: allocationId || "missing" } });
  await prisma.pendingInventoryReservation.deleteMany({
    where: { id: { in: [reservationId, closedReservationId].filter(Boolean) } },
  });
  await prisma.auditLog.deleteMany({ where: { userId: actorId || "missing" } });
  await prisma.inventoryEntry.deleteMany({ where: { id: entryId || "missing" } });
  await prisma.missingItem.deleteMany({ where: { id: missingItemId || "missing" } });
  await prisma.pending.deleteMany({
    where: { id: { in: [pendingId, closedPendingId].filter(Boolean) } },
  });
  closedPendingId = "";
  closedReservationId = "";
  if (batchIds.length > 0) {
    await prisma.productBatch.deleteMany({ where: { id: { in: batchIds } } });
  }
  if (productIds.length > 0) {
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
  }
  await prisma.user.deleteMany({ where: { id: actorId || "missing" } });
}

beforeEach(async () => {
  const stamp = `${Date.now()}${randomUUID().replaceAll("-", "").slice(0, 7)}`;
  const numericCore = Date.now().toString().slice(-8);

  const actor = await prisma.user.create({
    data: {
      email: `orion-stock-${stamp}@test.local`,
      name: "Orion stock repair actor",
      role: "SUPERADMIN",
    },
  });
  actorId = actor.id;

  const survivor = await prisma.product.create({
    data: {
      code: `ORION-SURVIVOR-${stamp}`,
      name: "Producto Orión consolidado",
      unit: "Caja",
      orionCode: `A${numericCore}`,
      needsReview: true,
    },
  });
  survivorId = survivor.id;

  const duplicate = await prisma.product.create({
    data: {
      code: `ORION-DUPLICATE-${stamp}`,
      name: "Producto Orión consolidado",
      unit: "Caja",
      orionCode: `A-${numericCore}`,
      needsReview: true,
    },
  });
  duplicateId = duplicate.id;

  const survivorBatch = await prisma.productBatch.create({
    data: { productId: survivorId, batchCode: "SIN LOTE", quantity: 3 },
  });
  survivorBatchId = survivorBatch.id;

  const collidingBatch = await prisma.productBatch.create({
    data: { productId: duplicateId, batchCode: "SIN LOTE", quantity: 5 },
  });
  collidingBatchId = collidingBatch.id;

  const directBatch = await prisma.productBatch.create({
    data: { productId: duplicateId, batchCode: `L-${numericCore}`, quantity: 2 },
  });
  directBatchId = directBatch.id;

  const pending = await prisma.pending.create({
    data: {
      productId: duplicateId,
      quantity: 2,
      promisedAt: new Date("2030-01-01T00:00:00.000Z"),
      createdById: actorId,
      inventoryReadyQuantity: 2,
      reservedInventoryQuantity: 2,
    },
  });
  pendingId = pending.id;

  const reservation = await prisma.pendingInventoryReservation.create({
    data: { pendingId, batchId: collidingBatchId, quantity: 2 },
  });
  reservationId = reservation.id;

  const entry = await prisma.inventoryEntry.create({
    data: {
      productId: duplicateId,
      productBatchId: collidingBatchId,
      quantity: 5,
      requestFingerprint: randomUUID(),
      createdById: actorId,
    },
  });
  entryId = entry.id;

  const missing = await prisma.missingItem.create({
    data: { productId: duplicateId, quantity: 1, originId: pendingId },
  });
  missingItemId = missing.id;

  const allocation = await prisma.inventoryAllocation.create({
    data: {
      inventoryEntryId: entryId,
      missingItemId,
      pendingId,
      productBatchId: collidingBatchId,
      quantity: 1,
    },
  });
  allocationId = allocation.id;
});

afterEach(cleanup);

describe("mergeOrionConflicts · consolidación PostgreSQL", () => {
  it("conserva unidades, ids, reservas, asignaciones y trazabilidad al consolidar", async () => {
    const before = {
      stock: await prisma.productBatch.aggregate({
        where: { productId: { in: [survivorId, duplicateId] } },
        _sum: { quantity: true },
      }),
      reservation: await prisma.pendingInventoryReservation.findUniqueOrThrow({
        where: { id: reservationId },
      }),
      allocation: await prisma.inventoryAllocation.findUniqueOrThrow({
        where: { id: allocationId },
      }),
    };

    const dryRun = await mergeOrionConflicts({ actorId, consolidateStock: true });
    expect(dryRun.applied).toBe(false);
    expect(dryRun.planned).toHaveLength(1);
    expect(dryRun.planned[0]?.batchMoves).toHaveLength(2);
    expect(await prisma.product.findUniqueOrThrow({ where: { id: duplicateId } })).toMatchObject({
      active: true,
      orionCode: expect.stringMatching(/^A-/),
    });

    const report = await mergeOrionConflicts({
      actorId,
      consolidateStock: true,
      apply: true,
      confirmation: ORION_REPAIR_CONFIRMATIONS.stockMerges,
    });

    expect(report.applied).toBe(true);
    expect(report.planned).toHaveLength(1);

    const batches = await prisma.productBatch.findMany({
      where: { id: { in: [survivorBatchId, collidingBatchId, directBatchId] } },
      orderBy: { id: "asc" },
    });
    expect(batches).toHaveLength(3);
    expect(batches.every((batch) => batch.productId === survivorId)).toBe(true);
    expect(batches.reduce((sum, batch) => sum + batch.quantity, 0)).toBe(
      before.stock._sum.quantity,
    );
    expect(batches.find((batch) => batch.id === collidingBatchId)).toMatchObject({
      batchCode: `SIN LOTE [ORION-MERGE:${collidingBatchId}]`,
      quantity: 5,
    });
    expect(batches.find((batch) => batch.id === directBatchId)).toMatchObject({
      batchCode: expect.stringMatching(/^L-/),
      quantity: 2,
    });

    expect(await prisma.pendingInventoryReservation.findUniqueOrThrow({ where: { id: reservationId } })).toEqual(
      before.reservation,
    );
    expect(await prisma.inventoryAllocation.findUniqueOrThrow({ where: { id: allocationId } })).toEqual(
      before.allocation,
    );
    expect(await prisma.inventoryEntry.findUniqueOrThrow({ where: { id: entryId } })).toMatchObject({
      productId: survivorId,
      productBatchId: collidingBatchId,
      quantity: 5,
    });
    expect(await prisma.pending.findUniqueOrThrow({ where: { id: pendingId } })).toMatchObject({
      productId: survivorId,
    });
    expect(await prisma.missingItem.findUniqueOrThrow({ where: { id: missingItemId } })).toMatchObject({
      productId: survivorId,
    });
    expect(await prisma.product.findUniqueOrThrow({ where: { id: duplicateId } })).toMatchObject({
      active: false,
      orionCode: null,
    });

    const batchAudits = await prisma.auditLog.findMany({
      where: {
        userId: actorId,
        action: AUDIT_ACTIONS.INVENTORY_BATCH_REASSIGN,
        entityId: { in: [collidingBatchId, directBatchId] },
      },
    });
    expect(batchAudits).toHaveLength(2);
  });

  it.each(["CANCELADO", "ENTREGADO"] as const)(
    "bloquea el grupo sin mover nada si un pendiente %s conserva una reserva sobre un lote perdedor",
    async (status) => {
      const closed = await prisma.pending.create({
        data: {
          productId: duplicateId,
          quantity: 1,
          promisedAt: new Date("2030-01-01T00:00:00.000Z"),
          createdById: actorId,
          status,
          inventoryReadyQuantity: 1,
          reservedInventoryQuantity: 1,
        },
      });
      closedPendingId = closed.id;
      const closedReservation = await prisma.pendingInventoryReservation.create({
        data: { pendingId: closedPendingId, batchId: directBatchId, quantity: 1 },
      });
      closedReservationId = closedReservation.id;

      const batchesBefore = await prisma.productBatch.findMany({
        where: { id: { in: [survivorBatchId, collidingBatchId, directBatchId] } },
        orderBy: { id: "asc" },
      });

      const report = await mergeOrionConflicts({
        actorId,
        consolidateStock: true,
        apply: true,
        confirmation: ORION_REPAIR_CONFIRMATIONS.stockMerges,
      });

      const group = report.blocked.find((blocked) =>
        blocked.codes.some((code) => code.id === duplicateId),
      );
      expect(group?.reason).toContain("1 reserva(s)");
      expect(report.planned.some((plan) => plan.loserIds.includes(duplicateId))).toBe(false);
      expect(report.applicationFailures).toEqual([]);

      expect(
        await prisma.productBatch.findMany({
          where: { id: { in: [survivorBatchId, collidingBatchId, directBatchId] } },
          orderBy: { id: "asc" },
        }),
      ).toEqual(batchesBefore);
      expect(await prisma.pending.findUniqueOrThrow({ where: { id: pendingId } })).toMatchObject({
        productId: duplicateId,
      });
      expect(await prisma.product.findUniqueOrThrow({ where: { id: duplicateId } })).toMatchObject({
        active: true,
        orionCode: expect.stringMatching(/^A-/),
      });
      expect(
        await prisma.auditLog.count({
          where: { userId: actorId, action: AUDIT_ACTIONS.INVENTORY_BATCH_REASSIGN },
        }),
      ).toBe(0);
    },
  );
});
