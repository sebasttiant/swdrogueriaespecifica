import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";
import { prisma } from "@/lib/db/prisma";
import { Prisma } from "@/lib/generated/prisma/client";
import { MANAGEMENT_STATUSES } from "@/features/pendientes/management-status";
import {
  canonicalOrionCode,
  findCaseOnlyOrionCollisions,
  orionRepairGroupKey,
} from "@/server/domain/catalog/orion-code";
import {
  pickOrionConflictSurvivor,
  type OrionConflictCandidate,
} from "@/server/domain/catalog/orion-conflict-survivor";
import {
  ORION_REPAIR_CONFIRM_ENV,
  ORION_REPAIR_CONFIRMATIONS,
  ORION_REPAIR_EXIT,
  assertOrionRepairActor,
  assertOrionRepairConfirmation,
  canonicalCollision,
  formatOrionGuardSections,
  type OrionCodeHolder,
  type OrionManualReviewCluster,
  type OrionRepairBlocker,
} from "@/server/services/orion-code-normalization.service";
import {
  recordAuditInTransaction,
  type TransactionalAuditWriter,
} from "@/server/services/transactional-audit.service";

// --------------------------------------------------------------------------
// WINDOW 3 — fusiona filas que comparten el mismo número de Orión escrito
// distinto (`31972` + `a-31972` → una sola con `A31972`).
//
// Distinto de `repair-product-identity`: esa herramienta se niega a desactivar
// un producto que YA tiene su propio código Orion, porque en el incidente
// SEDATIF `15637` y `A15637` podían ser identidades distintas. Acá el núcleo
// numérico YA demostró que son la misma identidad de Orión (medido en prod el
// 31/10/2026: 160 grupos tras el renombre canónico).
//
// Dry-run por defecto. Sin `consolidateStock` no mueve inventario: si dos
// copias tienen stock, el grupo queda bloqueado (se informa y se salta; los
// demás siguen). Con `consolidateStock` (confirmación propia) cada ProductBatch
// de los perdedores pasa al sobreviviente conservando id y cantidad; si solo
// una copia tiene stock, esa sobrevive y no se mueve ninguna unidad. El
// sobreviviente se elige con `pickOrionConflictSurvivor`.
//
// Corre DESPUÉS de `repair-codes`. Comparte sus guardas (responsable,
// confirmación exacta, preflight y códigos de salida): ver
// `orion-code-normalization.service.ts`. Dos clases de "bloqueo", a propósito
// distintas:
//
//   grupo bloqueado    decisión de negocio pendiente (stock en varias copias).
//                      Se salta ese grupo; no frena a los demás.
//   bloqueo preflight  algo que haría fallar el apply a mitad de camino (el
//                      canónico lo ocupa un producto fuera del grupo, por
//                      ejemplo INACTIVO → P2002). Con uno, apply se niega
//                      entero antes de la primera escritura.
// --------------------------------------------------------------------------

const OPEN_PENDING_STATUSES = ["PENDIENTE", "PARCIAL", ...MANAGEMENT_STATUSES] as const;
const OPEN_MISSING_STATUSES = ["FALTANTE", "PEDIDO", "EN_BODEGA"] as const;

export type OrionBatchMovePlan = {
  batchId: string;
  fromProductId: string;
  toProductId: string;
  fromBatchCode: string;
  toBatchCode: string;
  quantity: number;
};

export type OrionMergeGroupPlan = {
  core: string;
  canonicalCode: string;
  survivorId: string;
  loserIds: string[];
  pendingIds: string[];
  missingItemIds: string[];
  batchMoves: OrionBatchMovePlan[];
  codes: { id: string; orionCode: string; stock: number }[];
};

export type OrionMergeBlockedGroup = {
  core: string;
  reason: string;
  codes: { id: string; orionCode: string; stock: number }[];
};

export type OrionMergeReport = {
  planned: OrionMergeGroupPlan[];
  blocked: OrionMergeBlockedGroup[];
  /** Fuera de convención, distintos solo en mayúsculas: nunca se fusionan. */
  manualReview: OrionManualReviewCluster[];
  /** Lo que haría fallar el apply a mitad de camino. Con uno, apply se niega. */
  blockers: OrionRepairBlocker[];
  /** Grupos cuyo plan quedó obsoleto entre el preflight y su transacción. */
  applicationFailures: OrionMergeBlockedGroup[];
  applied: boolean;
  /** Se pidió apply y el preflight lo rechazó sin escribir nada. */
  refused: boolean;
};

class MergeConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeConcurrencyError";
  }
}

type ProductRow = {
  id: string;
  name: string;
  orionCode: string;
  createdAt: Date;
  active: boolean;
  needsReview: boolean;
  identityVersion: number;
  catalogVersion: number;
};

type ProductInventory = { legacy: number; canonical: number; total: number };

async function inventoryForProduct(
  tx: Prisma.TransactionClient,
  productId: string,
): Promise<ProductInventory> {
  const [legacy, canonical] = await Promise.all([
    tx.productBatch.aggregate({
      where: { productId },
      _sum: { quantity: true },
    }),
    tx.lot.aggregate({ where: { productId }, _sum: { onHand: true } }),
  ]);
  const legacyQuantity = legacy._sum.quantity ?? 0;
  const canonicalQuantity = canonical._sum.onHand ?? 0;
  return {
    legacy: legacyQuantity,
    canonical: canonicalQuantity,
    total: legacyQuantity + canonicalQuantity,
  };
}

async function stockForProduct(
  tx: Prisma.TransactionClient,
  productId: string,
): Promise<number> {
  return (await inventoryForProduct(tx, productId)).total;
}

type BatchRow = {
  id: string;
  productId: string;
  batchCode: string;
  quantity: number;
};

function collisionSafeBatchCode(batchCode: string, batchId: string): string {
  return `${batchCode} [ORION-MERGE:${batchId}]`;
}

function planBatchMoves(
  batches: readonly BatchRow[],
  survivorId: string,
  loserIds: readonly string[],
): OrionBatchMovePlan[] {
  const usedCodes = new Set(
    batches.filter((batch) => batch.productId === survivorId).map((batch) => batch.batchCode),
  );
  const losers = new Set(loserIds);
  const moves: OrionBatchMovePlan[] = [];
  for (const batch of [...batches].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!losers.has(batch.productId)) continue;
    let targetCode = batch.batchCode;
    if (usedCodes.has(targetCode)) {
      targetCode = collisionSafeBatchCode(batch.batchCode, batch.id);
    }
    if (usedCodes.has(targetCode)) {
      throw new MergeConcurrencyError(
        `El código de lote destino ${targetCode} ya existe en ${survivorId}.`,
      );
    }
    usedCodes.add(targetCode);
    moves.push({
      batchId: batch.id,
      fromProductId: batch.productId,
      toProductId: survivorId,
      fromBatchCode: batch.batchCode,
      toBatchCode: targetCode,
      quantity: batch.quantity,
    });
  }
  return moves;
}

/**
 * Plan de lotes de un grupo con consolidación autorizada, o el motivo por el
 * que ese grupo (y solo ese) queda bloqueado.
 */
async function planConsolidation(
  survivorId: string,
  loserIds: readonly string[],
  pendingIds: readonly string[],
): Promise<{ moves: OrionBatchMovePlan[] } | { reason: string }> {
  let moves: OrionBatchMovePlan[];
  try {
    moves = planBatchMoves(
      (await prisma.productBatch.findMany({
        where: { productId: { in: [survivorId, ...loserIds] } },
        select: { id: true, productId: true, batchCode: true, quantity: true },
        orderBy: { id: "asc" },
      })) as BatchRow[],
      survivorId,
      loserIds,
    );
  } catch (error) {
    // Un código destino imposible frena SOLO este grupo: se informa como
    // bloqueado y la corrida sigue con los demás.
    if (!(error instanceof MergeConcurrencyError)) throw error;
    return { reason: error.message };
  }

  // Una reserva sobre un lote perdedor cuyo pendiente NO viaja con el grupo
  // (cerrado, entregado o cancelado) quedaría con pending.productId ≠
  // batch.productId después de mover el lote: la reparación de invariantes lo
  // trata como bloqueo. Se decide a mano.
  const foreignReservations = await prisma.pendingInventoryReservation.count({
    where: {
      batch: { productId: { in: [...loserIds] } },
      pendingId: { notIn: [...pendingIds] },
    },
  });
  if (foreignReservations > 0) {
    return {
      reason:
        `${foreignReservations} reserva(s) sobre lotes de los perdedores pertenecen a ` +
        "pendientes que no se reasignan (no abiertos); moverlas rompería " +
        "pending.productId = lote.productId. Resolvelas antes de consolidar.",
    };
  }
  return { moves };
}

/**
 * Calcula el plan de merge. Con `apply` escribe grupo por grupo en su propia
 * transacción: un grupo bloqueado a mitad de camino no deshace los ya hechos.
 */
export async function mergeOrionConflicts(
  options: {
    apply?: boolean;
    actorId: string;
    confirmation?: string;
    consolidateStock?: boolean;
  },
  deps: { writeAudit?: TransactionalAuditWriter } = {},
): Promise<OrionMergeReport> {
  const writeAudit = deps.writeAudit ?? recordAuditInTransaction;
  const apply = options.apply === true;
  const consolidateStock = options.consolidateStock === true;

  assertOrionRepairConfirmation(
    consolidateStock ? "stockMerges" : "merges",
    apply,
    options.confirmation,
  );
  await assertOrionRepairActor(options.actorId);

  // TODAS las filas con código: un inactivo también ocupa el índice único y
  // es el que hacía reventar la canonización del sobreviviente con P2002.
  const coded = (await prisma.product.findMany({
    where: { orionCode: { not: null } },
    select: {
      id: true,
      name: true,
      orionCode: true,
      createdAt: true,
      active: true,
      needsReview: true,
      identityVersion: true,
      catalogVersion: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  })) as ProductRow[];

  const holders = new Map<string, OrionCodeHolder>(
    coded.map((product) => [product.orionCode, product]),
  );
  const products = coded.filter((product) => product.active);

  const caseOnly = findCaseOnlyOrionCollisions(products);
  const inManualReview = new Set(
    caseOnly.flatMap((cluster) => cluster.products.map((product) => product.id)),
  );
  const manualReview: OrionManualReviewCluster[] = caseOnly.map((cluster) => ({
    key: cluster.key,
    products: cluster.products.map((product) => ({
      productId: product.id,
      name: product.name,
      currentCode: product.orionCode,
    })),
  }));

  const byCore = new Map<string, ProductRow[]>();
  for (const product of products) {
    if (inManualReview.has(product.id)) continue;
    const core = orionRepairGroupKey(product.orionCode);
    const group = byCore.get(core);
    if (group) group.push(product);
    else byCore.set(core, [product]);
  }

  const planned: OrionMergeGroupPlan[] = [];
  const blocked: OrionMergeBlockedGroup[] = [];
  const blockers: OrionRepairBlocker[] = [];

  for (const [core, group] of byCore) {
    if (group.length < 2) continue;

    const inventories = new Map<string, ProductInventory>();
    const stocks = new Map<string, number>();
    for (const product of group) {
      const inventory = await inventoryForProduct(prisma, product.id);
      inventories.set(product.id, inventory);
      stocks.set(product.id, inventory.total);
    }

    const codes = group.map((product) => ({
      id: product.id,
      orionCode: product.orionCode,
      stock: stocks.get(product.id) ?? 0,
    }));

    const canonicalCode = canonicalOrionCode(group[0]!.orionCode);
    const candidates: OrionConflictCandidate[] = group.map((product) => ({
      id: product.id,
      orionCode: product.orionCode,
      stock: stocks.get(product.id) ?? 0,
      createdAt: product.createdAt,
    }));

    const decision = pickOrionConflictSurvivor(canonicalCode, candidates, {
      consolidateStock,
    });
    if (decision.status === "blocked") {
      blocked.push({ core, reason: decision.reason, codes });
      continue;
    }

    const survivorId = decision.survivorId;
    const losers = group.filter((product) => product.id !== survivorId);

    const loserIds = losers.map((product) => product.id);

    if (consolidateStock) {
      const canonicalStock = group.find(
        (product) => (inventories.get(product.id)?.canonical ?? 0) > 0,
      );
      if (canonicalStock) {
        blocked.push({
          core,
          reason:
            `El producto ${canonicalStock.id} tiene stock en lots/ledger canónico; ` +
            "esta reparación preserva ese ledger y no lo reescribe.",
          codes,
        });
        continue;
      }
    } else {
      // Sin la autorización separada, el comportamiento histórico no cambia:
      // un perdedor con stock bloquea el grupo y nunca se mueve inventario.
      const stockOnLoser = losers.find((product) => (stocks.get(product.id) ?? 0) > 0);
      if (stockOnLoser) {
        blocked.push({
          core,
          reason: `El perdedor ${stockOnLoser.id} todavía tiene stock.`,
          codes,
        });
        continue;
      }
    }

    // El canónico se escribe en el sobreviviente después de liberar los
    // códigos de los perdedores. Si lo ocupa alguien FUERA del grupo, ese
    // UPDATE choca con el índice único: se predice acá, no a mitad del apply.
    const collision = canonicalCollision(
      survivorId,
      canonicalCode,
      holders,
      new Set(group.map((product) => product.id)),
    );
    if (collision) blockers.push(collision);

    const [openPendings, openMissing] = await Promise.all([
      prisma.pending.findMany({
        where: { productId: { in: loserIds }, status: { in: [...OPEN_PENDING_STATUSES] } },
        select: { id: true },
      }),
      prisma.missingItem.findMany({
        where: { productId: { in: loserIds }, status: { in: [...OPEN_MISSING_STATUSES] } },
        select: { id: true },
      }),
    ]);

    const pendingIds = openPendings.map((row) => row.id);
    let batchMoves: OrionBatchMovePlan[] = [];
    if (consolidateStock) {
      const consolidation = await planConsolidation(survivorId, loserIds, pendingIds);
      if ("reason" in consolidation) {
        blocked.push({ core, reason: consolidation.reason, codes });
        continue;
      }
      batchMoves = consolidation.moves;
    }

    planned.push({
      core,
      canonicalCode,
      survivorId,
      loserIds,
      pendingIds,
      missingItemIds: openMissing.map((row) => row.id),
      batchMoves,
      codes,
    });
  }

  const base = { manualReview, blockers, applicationFailures: [] as OrionMergeBlockedGroup[] };
  if (!apply) return { ...base, planned, blocked, applied: false, refused: false };
  if (blockers.length > 0) {
    return { ...base, planned, blocked, applied: false, refused: true };
  }

  const stillPlanned: OrionMergeGroupPlan[] = [];
  const newlyBlocked: OrionMergeBlockedGroup[] = [...blocked];
  const applicationFailures: OrionMergeBlockedGroup[] = [];

  for (const plan of planned) {
    try {
      await prisma.$transaction(async (tx) => {
        await applyOneGroup(tx, plan, options.actorId, writeAudit, consolidateStock);
      });
      stillPlanned.push(plan);
    } catch (error) {
      if (error instanceof MergeConcurrencyError) {
        // La transacción del grupo ya hizo rollback: nada de este grupo quedó
        // escrito. Se informa como fallo de apply (salida 3), no como un
        // bloqueo de negocio silencioso.
        const failure = { core: plan.core, reason: error.message, codes: plan.codes };
        newlyBlocked.push(failure);
        applicationFailures.push(failure);
        continue;
      }
      throw error;
    }
  }

  return {
    planned: stillPlanned,
    blocked: newlyBlocked,
    manualReview,
    blockers,
    applicationFailures,
    applied: true,
    refused: false,
  };
}

async function applyOneGroup(
  tx: Prisma.TransactionClient,
  plan: OrionMergeGroupPlan,
  actorId: string,
  writeAudit: TransactionalAuditWriter,
  consolidateStock: boolean,
): Promise<void> {
  const context = { userId: actorId };
  const allIds = [plan.survivorId, ...plan.loserIds];

  const locked = await tx.$queryRaw<
    {
      id: string;
      orionCode: string | null;
      active: boolean;
      needsReview: boolean;
      identityVersion: number;
      catalogVersion: number;
    }[]
  >`
    SELECT id, "orionCode", active, "needsReview", "identityVersion", "catalogVersion"
      FROM products
     WHERE id = ANY(${allIds}::text[])
     ORDER BY id
       FOR UPDATE
  `;

  // Orden global de candados: products → product_batches → pendings. Es el
  // mismo orden de entradas, ajustes y reparación de invariantes.
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id
      FROM product_batches
     WHERE "productId" = ANY(${allIds}::text[])
     ORDER BY "expiresAt" ASC NULLS LAST, id ASC
       FOR UPDATE
  `);

  const byId = new Map(locked.map((row) => [row.id, row]));
  const survivor = byId.get(plan.survivorId);
  if (!survivor || !survivor.active) {
    throw new MergeConcurrencyError(
      `El sobreviviente ${plan.survivorId} no está activo o desapareció.`,
    );
  }

  for (const loserId of plan.loserIds) {
    const loser = byId.get(loserId);
    if (!loser || !loser.active) {
      throw new MergeConcurrencyError(`El perdedor ${loserId} cambió durante el merge.`);
    }
    if (plan.batchMoves.length === 0 && (await stockForProduct(tx, loserId)) > 0) {
      throw new MergeConcurrencyError(`El perdedor ${loserId} adquirió stock durante el merge.`);
    }
    if (
      loser.orionCode !== null &&
      orionRepairGroupKey(loser.orionCode) !== plan.core
    ) {
      throw new MergeConcurrencyError(
        `El perdedor ${loserId} ya no comparte el núcleo ${plan.core}.`,
      );
    }
  }

  if (consolidateStock) {
    await assertBatchPlanStillValid(tx, plan);
  }

  // 1) Consolidar inventario legado SIN recrear lotes. El id y la cantidad de
  // cada ProductBatch se conservan, así que reservas y asignaciones siguen
  // apuntando al mismo lote. Solo cambia el dueño; un código genérico repetido
  // recibe un sufijo determinista para respetar UNIQUE(productId, batchCode).
  for (const move of plan.batchMoves) {
    await moveBatch(tx, move);
    const entries = await tx.inventoryEntry.updateMany({
      where: { productBatchId: move.batchId, productId: move.fromProductId },
      data: { productId: move.toProductId },
    });
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.INVENTORY_BATCH_REASSIGN,
      module: AUDIT_MODULES.ENTRADAS,
      entity: "ProductBatch",
      entityId: move.batchId,
      before: {
        productId: move.fromProductId,
        batchCode: move.fromBatchCode,
        quantity: move.quantity,
      },
      after: {
        productId: move.toProductId,
        batchCode: move.toBatchCode,
        quantity: move.quantity,
        inventoryEntriesUpdated: entries.count,
        reason: "ORION_STOCK_CONSOLIDATION",
      },
      context,
    });
  }

  for (const loserId of plan.loserIds) {
    if ((await stockForProduct(tx, loserId)) > 0) {
      throw new MergeConcurrencyError(
        `El perdedor ${loserId} conservó stock después de la consolidación.`,
      );
    }
  }

  // 2) Liberar códigos de los perdedores (única: el canónico puede estar en
  //    uno de ellos).
  for (const loserId of plan.loserIds) {
    const loser = byId.get(loserId)!;
    if (loser.orionCode === null) continue;
    const released = await tx.product.updateMany({
      where: { id: loserId, identityVersion: loser.identityVersion },
      data: { orionCode: null, identityVersion: { increment: 1 } },
    });
    if (released.count !== 1) {
      throw new MergeConcurrencyError(`No se pudo liberar el código de ${loserId}.`);
    }
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.SKU_ORION_RELEASE,
      module: AUDIT_MODULES.PRODUCTOS,
      entity: "Product",
      entityId: loserId,
      before: { orionCode: loser.orionCode, identityVersion: loser.identityVersion },
      after: {
        orionCode: null,
        identityVersion: loser.identityVersion + 1,
        reason: "ORION_CORE_MERGE",
        mergedIntoProductId: plan.survivorId,
      },
      context,
    });
    loser.identityVersion += 1;
    loser.orionCode = null;
  }

  // 3) Canónico en el sobreviviente.
  if (survivor.orionCode !== plan.canonicalCode) {
    const from = survivor.orionCode;
    const fixed = await tx.product.updateMany({
      where: { id: survivor.id, identityVersion: survivor.identityVersion },
      data: { orionCode: plan.canonicalCode, identityVersion: { increment: 1 } },
    });
    if (fixed.count !== 1) {
      throw new MergeConcurrencyError(
        `No se pudo canonizar el sobreviviente ${survivor.id}.`,
      );
    }
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.SKU_ORION_FIX,
      module: AUDIT_MODULES.PRODUCTOS,
      entity: "Product",
      entityId: survivor.id,
      before: { orionCode: from, identityVersion: survivor.identityVersion },
      after: {
        orionCode: plan.canonicalCode,
        identityVersion: survivor.identityVersion + 1,
        reason: "ORION_CORE_MERGE",
      },
      context,
    });
    survivor.identityVersion += 1;
    survivor.orionCode = plan.canonicalCode;
  }

  // 4) Reasignar pendientes y faltantes abiertos de los perdedores.
  for (const pendingId of plan.pendingIds) {
    const before = await tx.pending.findUnique({
      where: { id: pendingId },
      select: { id: true, productId: true, status: true },
    });
    if (!before || !plan.loserIds.includes(before.productId)) {
      throw new MergeConcurrencyError(`El pendiente ${pendingId} ya no pertenece al grupo.`);
    }
    const moved = await tx.pending.updateMany({
      where: { id: pendingId, productId: before.productId, status: before.status as never },
      data: { productId: plan.survivorId },
    });
    if (moved.count !== 1) {
      throw new MergeConcurrencyError(`El pendiente ${pendingId} cambió durante el merge.`);
    }
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.PENDING_UPDATE,
      module: AUDIT_MODULES.PRODUCTOS,
      entity: "Pending",
      entityId: pendingId,
      before: { productId: before.productId, status: before.status },
      after: { productId: plan.survivorId, status: before.status, reason: "ORION_CORE_MERGE" },
      context,
    });
  }

  for (const missingItemId of plan.missingItemIds) {
    const before = await tx.missingItem.findUnique({
      where: { id: missingItemId },
      select: { id: true, productId: true, status: true },
    });
    if (!before || !plan.loserIds.includes(before.productId)) {
      throw new MergeConcurrencyError(`El faltante ${missingItemId} ya no pertenece al grupo.`);
    }
    const moved = await tx.missingItem.updateMany({
      where: {
        id: missingItemId,
        productId: before.productId,
        status: before.status as never,
      },
      data: { productId: plan.survivorId },
    });
    if (moved.count !== 1) {
      throw new MergeConcurrencyError(`El faltante ${missingItemId} cambió durante el merge.`);
    }
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.MISSING_STATUS_CHANGE,
      module: AUDIT_MODULES.PRODUCTOS,
      entity: "MissingItem",
      entityId: missingItemId,
      before: { productId: before.productId, status: before.status },
      after: { productId: plan.survivorId, status: before.status, reason: "ORION_CORE_MERGE" },
      context,
    });
  }

  // 5) Desactivar perdedores.
  for (const loserId of plan.loserIds) {
    const loser = byId.get(loserId)!;
    const deactivated = await tx.product.updateMany({
      where: { id: loserId, active: true, catalogVersion: loser.catalogVersion },
      data: { active: false, needsReview: true, catalogVersion: { increment: 1 } },
    });
    if (deactivated.count !== 1) {
      throw new MergeConcurrencyError(`No se pudo desactivar ${loserId}.`);
    }
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.PRODUCT_UPDATE,
      module: AUDIT_MODULES.PRODUCTOS,
      entity: "Product",
      entityId: loserId,
      before: {
        active: true,
        needsReview: loser.needsReview,
        catalogVersion: loser.catalogVersion,
      },
      after: {
        active: false,
        needsReview: true,
        catalogVersion: loser.catalogVersion + 1,
        replacedByProductId: plan.survivorId,
        reason: "ORION_CORE_MERGE",
      },
      context,
    });
  }
}

/**
 * Revalida, con product_batches ya bloqueados, lo que el plan de lotes dio por
 * hecho. Cualquier diferencia significa que el plan quedó obsoleto.
 */
async function assertBatchPlanStillValid(
  tx: Prisma.TransactionClient,
  plan: OrionMergeGroupPlan,
): Promise<void> {
  const current = await tx.productBatch.findMany({
    where: { productId: { in: [plan.survivorId, ...plan.loserIds] } },
    select: { id: true, productId: true, batchCode: true },
  });
  const movedIds = new Set(plan.batchMoves.map((move) => move.batchId));

  // a) El conjunto de lotes de los perdedores es exactamente el planificado.
  //    Un lote nuevo (aunque tenga cantidad 0) quedaría colgado del perdedor
  //    desactivado.
  const loserIds = new Set(plan.loserIds);
  const currentLoserBatchIds = current
    .filter((batch) => loserIds.has(batch.productId))
    .map((batch) => batch.id);
  if (
    currentLoserBatchIds.length !== movedIds.size ||
    currentLoserBatchIds.some((id) => !movedIds.has(id))
  ) {
    throw new MergeConcurrencyError(
      `Los lotes de los perdedores de ${plan.core} cambiaron durante el merge.`,
    );
  }

  // b) Ningún código destino apareció en el sobreviviente desde el plan.
  const survivorCodes = new Set(
    current
      .filter((batch) => batch.productId === plan.survivorId && !movedIds.has(batch.id))
      .map((batch) => batch.batchCode),
  );
  const taken = plan.batchMoves.find((move) => survivorCodes.has(move.toBatchCode));
  if (taken) {
    throw new MergeConcurrencyError(
      `El código de lote destino ${taken.toBatchCode} ya existe en ${plan.survivorId}.`,
    );
  }

  // c) Ninguna reserva sobre los lotes a mover pertenece a un pendiente que no
  //    viaja con el grupo (misma regla que el plan, ahora bajo candado).
  if (movedIds.size > 0) {
    const foreignReservations = await tx.pendingInventoryReservation.count({
      where: { batchId: { in: [...movedIds] }, pendingId: { notIn: plan.pendingIds } },
    });
    if (foreignReservations > 0) {
      throw new MergeConcurrencyError(
        `${foreignReservations} reserva(s) sobre lotes a mover de ${plan.core} pertenecen ` +
          "a pendientes fuera del plan.",
      );
    }
  }
}

async function moveBatch(
  tx: Prisma.TransactionClient,
  move: OrionBatchMovePlan,
): Promise<void> {
  let moved: { count: number };
  try {
    moved = await tx.productBatch.updateMany({
      where: {
        id: move.batchId,
        productId: move.fromProductId,
        batchCode: move.fromBatchCode,
        quantity: move.quantity,
      },
      data: {
        productId: move.toProductId,
        batchCode: move.toBatchCode,
      },
    });
  } catch (error) {
    // UNIQUE(productId, batchCode) chocó pese a las verificaciones previas:
    // alguien escribió el código destino en paralelo. Se trata como plan
    // obsoleto (rollback del grupo), no como falla de toda la corrida.
    if (isUniqueConflict(error)) {
      throw new MergeConcurrencyError(
        `El código destino ${move.toBatchCode} del lote ${move.batchId} ya existe en ` +
          `${move.toProductId}.`,
      );
    }
    throw error;
  }
  if (moved.count !== 1) {
    throw new MergeConcurrencyError(`El lote ${move.batchId} cambió durante el merge.`);
  }
}

// P2002 se detecta por estructura, como en pending.service.ts: en Prisma 7
// `meta.target` no es de fiar.
function isUniqueConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

/**
 * 0 si el plan es aplicable o se aplicó completo; 3 si el preflight encontró
 * bloqueos o algún grupo falló durante apply (su transacción hizo rollback).
 */
export function mergeExitCode(report: OrionMergeReport): number {
  return report.blockers.length > 0 || report.applicationFailures.length > 0
    ? ORION_REPAIR_EXIT.BLOCKED
    : ORION_REPAIR_EXIT.OK;
}

export function formatOrionMergeReport(report: OrionMergeReport): string {
  const estado =
    report.applicationFailures.length > 0
      ? "aplicación incompleta"
      : report.applied
        ? "aplicado"
        : report.refused
          ? "rechazado"
          : "plan";
  const lines: string[] = [
    `Estado: ${estado}`,
    "",
    `merges (${report.planned.length}):`,
  ];

  for (const plan of report.planned) {
    const codes = plan.codes.map((row) => `${row.orionCode}[${row.stock}]`).join(" | ");
    lines.push(
      `  - nº ${plan.core} → ${plan.canonicalCode}  survivor=${plan.survivorId}`,
      `      copias: ${codes}`,
      `      losers: ${plan.loserIds.join(", ") || "(ninguno)"}`,
      `      pendings=${plan.pendingIds.length} missing=${plan.missingItemIds.length}`,
      `      lotes=${plan.batchMoves.length} ` +
        `renombrados=${plan.batchMoves.filter((move) => move.fromBatchCode !== move.toBatchCode).length} ` +
        `unidades=${plan.batchMoves.reduce((sum, move) => sum + move.quantity, 0)}`,
    );
  }
  if (report.planned.length === 0) lines.push("  (ninguno)");

  lines.push("", `bloqueados (${report.blocked.length}):`);
  for (const group of report.blocked) {
    const codes = group.codes.map((row) => `${row.orionCode}[${row.stock}]`).join(" | ");
    lines.push(`  - nº ${group.core}: ${codes}`);
    lines.push(`      motivo: ${group.reason}`);
  }
  if (report.blocked.length === 0) lines.push("  (ninguno)");

  lines.push(...formatOrionGuardSections(report.manualReview, report.blockers));

  if (report.applicationFailures.length > 0) {
    lines.push("", `fallos durante apply (${report.applicationFailures.length}):`);
    for (const failure of report.applicationFailures) {
      lines.push(`  - nº ${failure.core}: ${failure.reason}`);
    }
  }

  lines.push(
    "",
    `totales: merges=${report.planned.length} bloqueados=${report.blocked.length} ` +
      `revisión-manual=${report.manualReview.length} bloqueos-preflight=${report.blockers.length}`,
  );

  if (report.refused) {
    lines.push(
      "",
      `Apply RECHAZADO: el preflight encontró ${report.blockers.length} bloqueo(s); no se escribió nada.`,
    );
  } else if (!report.applied) {
    lines.push(
      "",
      "Dry-run: no se escribió nada. Usá --apply para ejecutar.",
      `  --apply exige además ${ORION_REPAIR_CONFIRM_ENV}=` +
        `${report.planned.some((plan) => plan.batchMoves.length > 0) ? ORION_REPAIR_CONFIRMATIONS.stockMerges : ORION_REPAIR_CONFIRMATIONS.merges} ` +
        "y un preflight sin bloqueos.",
    );
  }

  return lines.join("\n");
}
