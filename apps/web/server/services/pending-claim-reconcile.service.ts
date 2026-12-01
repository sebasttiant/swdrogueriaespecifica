import type { Prisma } from "@/lib/generated/prisma/client";
import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";
import {
  lockProductBatches,
  releasePendingReservations,
  reserveBatchForPending,
  stockByProduct,
} from "@/server/repositories/product-batch.repository";
import { createMissingItem } from "@/server/repositories/missing-item.repository";
import { enqueuePendingAvailabilityNotification } from "@/server/services/notification-outbox.service";
import type { TransactionalAuditWriter } from "@/server/services/transactional-audit.service";

// --------------------------------------------------------------------------
// Reclamo de pendientes cuando el stock físico ya no cubre lo prometido.
//
// `inventoryReadyQuantity` + `DISPONIBLE_COMPLETO` es una PROMESA blanda: no
// mueve `product_batches.quantity`, pero la pantalla dice "Ya llegó". Si el
// estante baja (ajuste, corrección) y nadie reclama esa promesa, el falso
// arribo queda vivo — exactamente PROBIO / WELLBUTRIN / GLAUCOMED.
//
// Esta rutina deja la suma de lo reclamado por pendientes abiertos ≤ stock
// DISPONIBLE del producto. Conserva primero a quien llegó antes
// (`createdAt` ASC). Reescribe reservas de lote para que coincidan con lo
// que quedó reclamado, y abre/ajusta el faltante por el déficit.
// --------------------------------------------------------------------------

export type ClaimReconcileResult = {
  productId: string;
  physicalStock: number;
  clampedPendingIds: string[];
};

function availabilityFor(quantity: number, ready: number) {
  if (ready <= 0) return "ESPERANDO" as const;
  if (ready >= quantity) return "DISPONIBLE_COMPLETO" as const;
  return "DISPONIBLE_PARCIAL" as const;
}

/**
 * Baja reservas de UN lote hasta `cap`, empezando por los pendientes más
 * nuevos. Sin esto, un ajuste no podría dejar el lote por debajo de lo que
 * todavía figura reservado en filas viejas.
 */
export async function trimBatchReservationsToCap(
  tx: Prisma.TransactionClient,
  batchId: string,
  cap: number,
): Promise<void> {
  if (cap < 0) throw new RangeError(`cap must be >= 0, received ${cap}`);

  const rows = await tx.$queryRaw<
    { id: string; pendingId: string; quantity: number }[]
  >`
    SELECT r.id, r."pendingId", r.quantity
      FROM pending_inventory_reservations r
      JOIN pendings p ON p.id = r."pendingId"
     WHERE r."batchId" = ${batchId}
     ORDER BY p."createdAt" DESC, r.id DESC
     FOR UPDATE OF r
  `;

  let total = rows.reduce((sum, row) => sum + row.quantity, 0);
  for (const row of rows) {
    if (total <= cap) break;
    const excess = total - cap;
    const remove = Math.min(row.quantity, excess);
    if (remove === row.quantity) {
      await tx.pendingInventoryReservation.delete({ where: { id: row.id } });
    } else {
      await tx.pendingInventoryReservation.update({
        where: { id: row.id },
        data: { quantity: { decrement: remove } },
      });
    }
    total -= remove;
  }
}

async function rebuildSoftReservations(
  tx: Prisma.TransactionClient,
  pendingId: string,
  productId: string,
  keep: number,
  now: Date,
): Promise<number> {
  await releasePendingReservations(tx, pendingId);
  if (keep <= 0) return 0;

  const batches = await tx.productBatch.findMany({
    where: {
      productId,
      status: "DISPONIBLE",
      quantity: { gt: 0 },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: [{ expiresAt: { sort: "asc", nulls: "last" } }, { id: "asc" }],
    select: { id: true, quantity: true },
  });

  let left = keep;
  for (const batch of batches) {
    if (left <= 0) break;
    const { _sum } = await tx.pendingInventoryReservation.aggregate({
      where: { batchId: batch.id },
      _sum: { quantity: true },
    });
    const freeOnBatch = Math.max(batch.quantity - (_sum.quantity ?? 0), 0);
    const take = Math.min(freeOnBatch, left);
    if (take <= 0) continue;
    await reserveBatchForPending(tx, pendingId, batch.id, take);
    left -= take;
  }
  return keep - left;
}

async function upsertDeficitMissingItem(
  tx: Prisma.TransactionClient,
  input: {
    pendingId: string;
    productId: string;
    deficit: number;
    actorId: string;
  },
): Promise<void> {
  const existing = await tx.missingItem.findFirst({
    where: {
      originId: input.pendingId,
      status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] },
    },
    orderBy: { createdAt: "desc" },
  });

  if (input.deficit <= 0) {
    if (existing) {
      await tx.missingItem.update({
        where: { id: existing.id },
        data: { status: "CANCELADO" },
      });
    }
    return;
  }

  if (existing) {
    // `quantity` is the total need and `receivedQuantity` what already came
    // in, so the outstanding part is their difference. Setting quantity to the
    // deficit alone forgot partial receipts and could even drop below them.
    await tx.missingItem.update({
      where: { id: existing.id },
      data: { quantity: existing.receivedQuantity + input.deficit },
    });
    return;
  }

  await createMissingItem(
    {
      productId: input.productId,
      quantity: input.deficit,
      originId: input.pendingId,
      createdById: input.actorId,
      status: "FALTANTE",
    },
    tx,
  );
}

/**
 * Alinea promesas abiertas del producto con el stock físico DISPONIBLE.
 */
export async function reconcilePendingClaimsForProduct(
  tx: Prisma.TransactionClient,
  input: {
    productId: string;
    actorId: string;
    writeAudit: TransactionalAuditWriter;
    reason: string;
  },
): Promise<ClaimReconcileResult> {
  const now = new Date();
  // Lock order: products → batches → pendings. Callers hold the product row
  // FOR UPDATE; the batches and open pendings are locked here BEFORE they are
  // read, so a concurrent delivery or cancellation cannot change them between
  // the read and the rebuild.
  await lockProductBatches(tx, input.productId);
  await tx.$queryRaw`
    SELECT id FROM pendings
    WHERE "productId" = ${input.productId}
      AND status NOT IN ('ENTREGADO', 'CANCELADO', 'CLOSED_PARTIAL')
    ORDER BY id
    FOR UPDATE
  `;
  const physicalStock = await stockByProduct(input.productId, now, tx);

  const pendings = await tx.pending.findMany({
    where: {
      productId: input.productId,
      status: { notIn: ["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"] },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      quantity: true,
      deliveredQuantity: true,
      invoicedQuantity: true,
      inventoryReadyQuantity: true,
      reservedInventoryQuantity: true,
      availabilityStatus: true,
    },
  });

  // Release every open promise of the product BEFORE rebuilding any of them.
  // Rebuilding one at a time let a newer pending keep units on a batch while
  // an older one was looking for free stock, so the oldest could be starved.
  for (const pending of pendings) {
    await releasePendingReservations(tx, pending.id);
  }

  let remaining = physicalStock;
  const clampedPendingIds: string[] = [];

  for (const pending of pendings) {
    const remainingDemand = Math.max(
      pending.quantity - pending.deliveredQuantity,
      0,
    );
    const desiredLiveReservation = Math.min(
      remainingDemand,
      Math.max(
        pending.inventoryReadyQuantity - pending.deliveredQuantity,
        pending.invoicedQuantity - pending.deliveredQuantity,
        0,
      ),
    );
    const keepTarget = Math.min(desiredLiveReservation, remaining);

    // Reservations cover only undelivered physical units. Delivered units have
    // already left the batch and remain represented in inventoryReadyQuantity.
    const placed = await rebuildSoftReservations(
      tx,
      pending.id,
      input.productId,
      keepTarget,
      now,
    );
    const keepReservation = Math.min(keepTarget, placed);
    const keepReady = pending.deliveredQuantity + keepReservation;
    remaining -= keepReservation;

    if (
      keepReady === pending.inventoryReadyQuantity &&
      keepReservation === pending.reservedInventoryQuantity &&
      placed === keepTarget
    ) {
      continue;
    }

    const availabilityStatus = availabilityFor(pending.quantity, keepReady);
    await tx.pending.update({
      where: { id: pending.id },
      data: {
        inventoryReadyQuantity: keepReady,
        reservedInventoryQuantity: keepReservation,
        availabilityStatus,
      },
    });

    // Usually a clamp, but a pending invoiced without stock takes its target
    // from `invoicedQuantity`, so the rebuild can RAISE it into DISPONIBLE_*.
    // That is an availability transition like registration or an entry: same
    // canonical notice, same transaction, deduped by the state reached. A
    // clamp lowers what is ready and is never news, even if still available.
    if (keepReady > pending.inventoryReadyQuantity && availabilityStatus !== "ESPERANDO") {
      await enqueuePendingAvailabilityNotification(
        { pendingId: pending.id, availabilityStatus },
        tx,
      );
    }

    await upsertDeficitMissingItem(tx, {
      pendingId: pending.id,
      productId: input.productId,
      deficit: pending.quantity - keepReady,
      actorId: input.actorId,
    });

    await input.writeAudit(tx, {
      action: AUDIT_ACTIONS.PENDING_UPDATE,
      module: AUDIT_MODULES.PENDIENTES,
      entity: "Pending",
      entityId: pending.id,
      before: {
        inventoryReadyQuantity: pending.inventoryReadyQuantity,
        reservedInventoryQuantity: pending.reservedInventoryQuantity,
        availabilityStatus: pending.availabilityStatus,
      },
      after: {
        inventoryReadyQuantity: keepReady,
        reservedInventoryQuantity: keepReservation,
        availabilityStatus,
        reason: input.reason,
        physicalStock,
      },
      context: { userId: input.actorId },
    });

    clampedPendingIds.push(pending.id);
  }

  return {
    productId: input.productId,
    physicalStock,
    clampedPendingIds,
  };
}
