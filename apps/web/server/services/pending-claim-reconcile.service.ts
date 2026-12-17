import type { Prisma } from "@/lib/generated/prisma/client";
import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";
import {
  lockProductBatches,
  stockByProduct,
} from "@/server/repositories/product-batch.repository";
import { createMissingItem } from "@/server/repositories/missing-item.repository";
import type { TransactionalAuditWriter } from "@/server/services/transactional-audit.service";

// --------------------------------------------------------------------------
// Reclamo de pendientes cuando el stock físico ya no cubre lo prometido.
//
// `inventoryReadyQuantity` + `DISPONIBLE_COMPLETO` es una PROMESA blanda: no
// mueve `product_batches.quantity`, pero la pantalla dice "Ya llegó". Si el
// estante baja (ajuste, corrección) y nadie reclama esa promesa, el falso
// arribo queda vivo — exactamente PROBIO / WELLBUTRIN / GLAUCOMED.
//
// Esta rutina SOLO RECORTA Y LIBERA (S8). Deja cada reserva viva dentro de lo
// que su lote físico todavía sostiene (recortando primero a los pendientes más
// nuevos), baja `inventoryReadyQuantity`/`reservedInventoryQuantity` a lo que
// quedó respaldado, y abre/ajusta el faltante por el déficit.
//
// Nunca crea ni mueve reservas, nunca sube lo listo/reservado ni la
// disponibilidad y nunca encola `pending.availability.*`: "todo pendiente
// nuevo empieza esperando; solo una entrada o confirmación real lo habilita"
// (S2). Antes reconstruía reservas FEFO contra todo el stock del producto, así
// que un ajuste, la reparación de invariantes o `reconcile-pending-claims`
// podían reclamar lotes históricos y revivir un "Listo para facturar" falso.
// --------------------------------------------------------------------------

export type ClaimReconcileResult = {
  productId: string;
  physicalStock: number;
  clampedPendingIds: string[];
};

type AvailabilityStatus =
  | "ESPERANDO"
  | "LLEGO_BODEGA"
  | "DISPONIBLE_PARCIAL"
  | "DISPONIBLE_COMPLETO";

const AVAILABILITY_RANK: Record<AvailabilityStatus, number> = {
  ESPERANDO: 0,
  LLEGO_BODEGA: 1,
  DISPONIBLE_PARCIAL: 2,
  DISPONIBLE_COMPLETO: 3,
};

function availabilityFor(quantity: number, ready: number): AvailabilityStatus {
  if (ready <= 0) return "ESPERANDO";
  if (ready >= quantity) return "DISPONIBLE_COMPLETO";
  return "DISPONIBLE_PARCIAL";
}

/** The lower of two states: a release may lower availability, never raise it. */
function notAbove(
  next: AvailabilityStatus,
  current: AvailabilityStatus,
): AvailabilityStatus {
  return AVAILABILITY_RANK[next] > AVAILABILITY_RANK[current] ? current : next;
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

type LiveReservationRow = {
  id: string;
  pendingId: string;
  batchId: string;
  quantity: number;
  batchProductId: string;
  batchQuantity: number;
  /** DISPONIBLE and not expired: the only lots that can back a promise. */
  usable: boolean;
};

/**
 * Alinea promesas abiertas del producto con el stock físico DISPONIBLE, solo
 * hacia abajo: recorta/libera reservas que el estante no sostiene y baja lo
 * listo a lo que quedó respaldado. Nunca reserva, nunca sube lo listo ni la
 * disponibilidad y nunca encola avisos de disponibilidad (S8).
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
  // the read and the trim.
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
      inventoryReadyQuantity: true,
      reservedInventoryQuantity: true,
      availabilityStatus: true,
    },
  });

  // Live reservations of the open pendings, newest pending first and, inside
  // one pending, the lot that expires last first: that is the order in which
  // units are released, so the oldest customer and the FEFO lot are kept.
  const rows = await tx.$queryRaw<LiveReservationRow[]>`
    SELECT r.id,
           r."pendingId",
           r."batchId",
           r.quantity,
           b."productId" AS "batchProductId",
           b.quantity AS "batchQuantity",
           (b.status = 'DISPONIBLE'
             AND (b."expiresAt" IS NULL OR b."expiresAt" > ${now})) AS usable
      FROM pending_inventory_reservations r
      JOIN pendings p ON p.id = r."pendingId"
      JOIN product_batches b ON b.id = r."batchId"
     WHERE p."productId" = ${input.productId}
       AND p.status NOT IN ('ENTREGADO', 'CANCELADO', 'CLOSED_PARTIAL')
     ORDER BY p."createdAt" DESC, p.id DESC,
              b."expiresAt" DESC NULLS FIRST, b.id DESC, r.id DESC
     FOR UPDATE OF r
  `;
  const kept = new Map(rows.map((row) => [row.id, row.quantity]));

  // 1. A reservation on another product's lot, or on a lot that is not
  //    sellable (quarantine, retained, expired), backs nothing here.
  for (const row of rows) {
    if (row.batchProductId !== input.productId || !row.usable) kept.set(row.id, 0);
  }

  // 2. A pending never keeps more than it still promises: what is ready and
  //    not delivered, what is still owed, and its own reserved counter. This
  //    runs BEFORE the shared lot trim, so an older pending's invalid excess
  //    is released first and never evicts a newer pending's valid units.
  for (const pending of pendings) {
    const cap = Math.max(
      Math.min(
        pending.inventoryReadyQuantity - pending.deliveredQuantity,
        pending.quantity - pending.deliveredQuantity,
        pending.reservedInventoryQuantity,
      ),
      0,
    );
    const own = rows.filter((row) => row.pendingId === pending.id);
    let excess = own.reduce((sum, row) => sum + (kept.get(row.id) ?? 0), 0) - cap;
    for (const row of own) {
      if (excess <= 0) break;
      const remove = Math.min(kept.get(row.id) ?? 0, excess);
      kept.set(row.id, (kept.get(row.id) ?? 0) - remove);
      excess -= remove;
    }
  }

  // 3. No lot may hold more reserved than its physical quantity. Units held
  //    by rows this routine does not own (terminal or other-product pendings)
  //    count against the cap but are never touched here.
  const rowIds = new Set(rows.map((row) => row.id));
  const lots = new Map<string, number>();
  for (const row of rows) {
    if (row.batchProductId === input.productId) lots.set(row.batchId, row.batchQuantity);
  }
  for (const [batchId, batchQuantity] of lots) {
    const others = await tx.pendingInventoryReservation.findMany({
      where: { batchId },
      select: { id: true, quantity: true },
    });
    const heldByOthers = others
      .filter((other) => !rowIds.has(other.id))
      .reduce((sum, other) => sum + other.quantity, 0);
    let excess =
      rows
        .filter((row) => row.batchId === batchId)
        .reduce((sum, row) => sum + (kept.get(row.id) ?? 0), 0) -
      Math.max(batchQuantity - heldByOthers, 0);
    for (const row of rows) {
      if (excess <= 0) break;
      if (row.batchId !== batchId) continue;
      const remove = Math.min(kept.get(row.id) ?? 0, excess);
      kept.set(row.id, (kept.get(row.id) ?? 0) - remove);
      excess -= remove;
    }
  }

  // Release: rows only ever shrink or disappear.
  const touchedPendingIds = new Set<string>();
  for (const row of rows) {
    const keep = kept.get(row.id) ?? 0;
    if (keep === row.quantity) continue;
    touchedPendingIds.add(row.pendingId);
    if (keep <= 0) {
      await tx.pendingInventoryReservation.delete({ where: { id: row.id } });
    } else {
      await tx.pendingInventoryReservation.update({
        where: { id: row.id },
        data: { quantity: keep },
      });
    }
  }

  const clampedPendingIds: string[] = [];

  for (const pending of pendings) {
    const keepReservation = rows
      .filter((row) => row.pendingId === pending.id)
      .reduce((sum, row) => sum + (kept.get(row.id) ?? 0), 0);
    // Delivered units have already left the batch and stay represented in
    // inventoryReadyQuantity; the rest is exactly what is still reserved.
    // `Math.min` keeps the result from ever exceeding what was ready.
    const keepReady = Math.min(
      pending.inventoryReadyQuantity,
      pending.deliveredQuantity + keepReservation,
    );

    if (
      keepReady === pending.inventoryReadyQuantity &&
      keepReservation === pending.reservedInventoryQuantity &&
      !touchedPendingIds.has(pending.id)
    ) {
      continue;
    }

    const availabilityStatus = notAbove(
      availabilityFor(pending.quantity, keepReady),
      pending.availabilityStatus,
    );
    await tx.pending.update({
      where: { id: pending.id },
      data: {
        inventoryReadyQuantity: keepReady,
        reservedInventoryQuantity: keepReservation,
        availabilityStatus,
      },
    });

    // A release lowers what is ready: it is never availability news, so no
    // `pending.availability.*` notice is enqueued here.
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
