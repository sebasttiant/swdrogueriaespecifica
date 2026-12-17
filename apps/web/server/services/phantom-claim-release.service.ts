import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";
import { prisma } from "@/lib/db/prisma";
import type { Prisma } from "@/lib/generated/prisma/client";
import { createMissingItem } from "@/server/repositories/missing-item.repository";
import {
  lockProductForPendingReference,
  readPendingProductId,
} from "@/server/repositories/pending.repository";
import {
  recordAuditInTransaction,
  type TransactionalAuditWriter,
} from "@/server/services/transactional-audit.service";

// --------------------------------------------------------------------------
// S9 — liberación de reservas fantasma (herramienta de reparación auditada).
//
// Antes de la confirmación explícita de bodega (S1/S2), el alta de un
// pendiente reservaba stock histórico de `product_batches` a los milisegundos
// de nacer: el pendiente quedaba "Listo para facturar" sin que bodega hubiera
// entregado nada. Esta herramienta suelta esas reservas SOLO para los ids que
// el usuario eligió después de verificar físicamente, uno por transacción:
//
//   - borra las reservas del pendiente (el lote NUNCA cambia: una reserva no
//     decrementa el lote, así que soltarla tampoco lo incrementa);
//   - deja `inventoryReadyQuantity` y `reservedInventoryQuantity` en 0 y la
//     disponibilidad en ESPERANDO;
//   - garantiza UN riel abierto por lo adeudado, para que vuelva a aparecer en
//     Abastecimiento (mismo `createMissingItem` que usa el alta);
//   - escribe una auditoría `pending.update` en la misma transacción;
//   - no encola ningún aviso de disponibilidad.
//
// Se niega, sin escribir, ante cualquier evidencia de llegada real o de
// actividad comercial: pendiente terminal, entregas, facturación, reserva
// sobre un lote con entrada creada en/después del alta, asignación de una
// entrada, llegada marcada (LLEGO_BODEGA o faltante EN_BODEGA) o un riel
// ambiguo.
//
// Dry-run por defecto. `--apply` exige `CONFIRM_REPAIR_APPLY` exacto y, como
// los demás guiones de reparación, `DEPLOY_TARGET` igual al hostname del host
// (que llega al contenedor como `HOST_HOSTNAME`). Con `--apply`, si un solo id
// de la lista se rechaza en la revisión previa, no se escribe NINGUNO.
// --------------------------------------------------------------------------

export const PHANTOM_CLAIM_RELEASE_CONFIRM_ENV = "CONFIRM_REPAIR_APPLY";
export const PHANTOM_CLAIM_RELEASE_CONFIRMATION = "apply-phantom-claim-release";
export const PHANTOM_CLAIM_RELEASE_CHANNEL = "release-phantom-claims";
export const PHANTOM_CLAIM_RELEASE_MAX_IDS = 50;

export const PHANTOM_CLAIM_RELEASE_EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  refused: 3,
} as const;

const TERMINAL_STATUSES = ["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"] as const;
const OPEN_RAIL_STATUSES = ["FALTANTE", "PEDIDO", "EN_BODEGA"] as const;
const PENDING_ID_PATTERN = /^[a-z0-9]{20,40}$/;

export class PhantomClaimReleaseGuardError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = PHANTOM_CLAIM_RELEASE_EXIT.usage,
  ) {
    super(message);
    this.name = "PhantomClaimReleaseGuardError";
  }
}

export type PhantomClaimReleaseInput = {
  actorId: string;
  pendingIds: readonly string[];
  apply: boolean;
};

export type PhantomClaimRefusalCode =
  | "NOT_FOUND"
  | "TERMINAL"
  | "DELIVERED"
  | "INVOICED"
  | "ARRIVED_AT_WAREHOUSE"
  | "ENTRY_BACKED_RESERVATION"
  | "UNLINKED_LATER_ENTRY"
  | "ENTRY_ALLOCATION"
  | "AMBIGUOUS_RAIL"
  | "NOTHING_OUTSTANDING"
  | "CONCURRENT_CHANGE";

export type PhantomClaimRefusal = { code: PhantomClaimRefusalCode; detail: string };

export type PhantomClaimCounters = {
  availabilityStatus: string;
  inventoryReadyQuantity: number;
  reservedInventoryQuantity: number;
};

export type PhantomClaimReservation = {
  id: string;
  batchId: string;
  batchCode: string;
  quantity: number;
  batchQuantity: number;
  createdAt: Date;
};

export type PhantomClaimRail = {
  action: "create" | "adjust" | "keep";
  missingItemId: string | null;
  status: string;
  /** Lo que el riel abierto todavía pide (quantity - receivedQuantity); null si no existe. */
  fromOutstanding: number | null;
  toOutstanding: number;
};

export type PhantomClaimReleaseItem = {
  pendingId: string;
  outcome: "planned" | "released" | "noop" | "refused";
  refusals: PhantomClaimRefusal[];
  pending: {
    productName: string;
    orionCode: string | null;
    quantity: number;
    status: string;
    customerStatus: string;
    createdAt: Date;
  } | null;
  before: PhantomClaimCounters | null;
  after: PhantomClaimCounters | null;
  reservations: PhantomClaimReservation[];
  rail: PhantomClaimRail | null;
};

export type PhantomClaimReleaseReport = {
  mode: "dry-run" | "apply";
  applied: boolean;
  items: PhantomClaimReleaseItem[];
};

// --------------------------------------------------------------------------
// CLI: argumentos y guardas (puras, sin base).
// --------------------------------------------------------------------------

export function parsePhantomClaimReleaseCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): PhantomClaimReleaseInput {
  const usage = "Uso: --actor=<user id> --pendings=<id>[,<id>...] [--apply]";
  let actorId: string | undefined;
  let rawIds: string | undefined;
  let apply = false;
  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg.startsWith("--actor=")) actorId = arg.slice("--actor=".length).trim();
    else if (arg.startsWith("--pendings=")) rawIds = arg.slice("--pendings=".length);
    else throw new PhantomClaimReleaseGuardError(`Argumento desconocido: ${arg}. ${usage}`);
  }
  if (!actorId) {
    throw new PhantomClaimReleaseGuardError(
      `Falta --actor=<user id>: el ADMIN o SUPERADMIN que firma la auditoría. ${usage}`,
    );
  }
  if (rawIds === undefined) {
    throw new PhantomClaimReleaseGuardError(`Falta --pendings con la lista explícita de ids. ${usage}`);
  }
  const pendingIds = rawIds.split(",").map((id) => id.trim());
  if (pendingIds.length === 0 || pendingIds.some((id) => id.length === 0)) {
    throw new PhantomClaimReleaseGuardError("--pendings tiene un id vacío.");
  }
  const invalid = pendingIds.filter((id) => !PENDING_ID_PATTERN.test(id));
  if (invalid.length > 0) {
    throw new PhantomClaimReleaseGuardError(`Ids con formato inválido: ${invalid.join(", ")}.`);
  }
  const duplicated = pendingIds.filter((id, index) => pendingIds.indexOf(id) !== index);
  if (duplicated.length > 0) {
    throw new PhantomClaimReleaseGuardError(`Ids repetidos en --pendings: ${[...new Set(duplicated)].join(", ")}.`);
  }
  if (pendingIds.length > PHANTOM_CLAIM_RELEASE_MAX_IDS) {
    throw new PhantomClaimReleaseGuardError(
      `--pendings admite como máximo ${PHANTOM_CLAIM_RELEASE_MAX_IDS} ids por corrida.`,
    );
  }

  const deployTarget = env.DEPLOY_TARGET?.trim();
  const hostHostname = env.HOST_HOSTNAME?.trim();
  if (!deployTarget) {
    throw new PhantomClaimReleaseGuardError("DEPLOY_TARGET es obligatorio. No se leyó ni se escribió nada.");
  }
  if (!hostHostname) {
    throw new PhantomClaimReleaseGuardError(
      'HOST_HOSTNAME es obligatorio: pasalo con -e HOST_HOSTNAME="$(hostname)". No se leyó ni se escribió nada.',
    );
  }
  if (deployTarget !== hostHostname) {
    throw new PhantomClaimReleaseGuardError(
      `Este servidor es '${hostHostname}' y DEPLOY_TARGET='${deployTarget}'. No se ejecutó ninguna liberación.`,
      PHANTOM_CLAIM_RELEASE_EXIT.failure,
    );
  }
  if (apply && env[PHANTOM_CLAIM_RELEASE_CONFIRM_ENV] !== PHANTOM_CLAIM_RELEASE_CONFIRMATION) {
    throw new PhantomClaimReleaseGuardError(
      `--apply exige ${PHANTOM_CLAIM_RELEASE_CONFIRM_ENV}=${PHANTOM_CLAIM_RELEASE_CONFIRMATION}. No se leyó ni se escribió nada.`,
    );
  }
  return { actorId, pendingIds, apply };
}

export function phantomClaimReleaseExitCode(report: PhantomClaimReleaseReport): number {
  return report.items.some((item) => item.outcome === "refused")
    ? PHANTOM_CLAIM_RELEASE_EXIT.refused
    : PHANTOM_CLAIM_RELEASE_EXIT.ok;
}

export function exitCodeForPhantomClaimReleaseError(error: unknown): number {
  return error instanceof PhantomClaimReleaseGuardError ? error.exitCode : PHANTOM_CLAIM_RELEASE_EXIT.failure;
}

// --------------------------------------------------------------------------
// Servicio.
// --------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;

type PendingRow = {
  id: string;
  productId: string;
  quantity: number;
  status: string;
  availabilityStatus: string;
  customerStatus: string;
  inventoryReadyQuantity: number;
  reservedInventoryQuantity: number;
  invoicedQuantity: number;
  deliveredQuantity: number;
  cancelledQuantity: number;
  invoicedAt: Date | null;
  createdById: string | null;
  createdAt: Date;
  product: { name: string; orionCode: string | null };
};

type Plan = {
  item: PhantomClaimReleaseItem;
  pending: PendingRow | null;
  rail: { open: { id: string; quantity: number; receivedQuantity: number } | null } | null;
};

class PhantomClaimConcurrencyError extends Error {}

const TARGET: PhantomClaimCounters = {
  availabilityStatus: "ESPERANDO",
  inventoryReadyQuantity: 0,
  reservedInventoryQuantity: 0,
};

export async function releasePhantomClaims(
  input: PhantomClaimReleaseInput,
  deps: { writeAudit?: TransactionalAuditWriter } = {},
): Promise<PhantomClaimReleaseReport> {
  const writeAudit = deps.writeAudit ?? recordAuditInTransaction;
  await assertActor(input.actorId);

  // Revisión previa de TODA la lista (sin escribir). Con --apply, un solo
  // rechazo detiene la corrida entera: la lista se eligió como un todo.
  const preview: PhantomClaimReleaseItem[] = [];
  for (const pendingId of input.pendingIds) {
    preview.push(await prisma.$transaction(async (tx) => (await planRelease(tx, pendingId)).item));
  }
  if (!input.apply) return { mode: "dry-run", applied: false, items: preview };
  if (preview.some((item) => item.outcome === "refused")) {
    return { mode: "apply", applied: false, items: preview };
  }

  const items: PhantomClaimReleaseItem[] = [];
  for (const pendingId of input.pendingIds) {
    try {
      items.push(
        await prisma.$transaction(async (tx) => {
          const plan = await planRelease(tx, pendingId);
          if (plan.item.outcome !== "planned") return plan.item;
          await executeRelease(tx, plan, input.actorId, writeAudit);
          return { ...plan.item, outcome: "released" as const };
        }),
      );
    } catch (error) {
      if (!(error instanceof PhantomClaimConcurrencyError)) throw error;
      items.push({
        ...emptyItem(pendingId),
        outcome: "refused",
        refusals: [{ code: "CONCURRENT_CHANGE", detail: error.message }],
      });
    }
  }
  return {
    mode: "apply",
    applied: items.some((item) => item.outcome === "released"),
    items,
  };
}

async function assertActor(actorId: string): Promise<void> {
  const actor = await prisma.user.findUnique({
    where: { id: actorId },
    select: { role: true, active: true, archivedAt: true },
  });
  if (!actor) throw new PhantomClaimReleaseGuardError(`--actor=${actorId} no existe en la base.`);
  if (!actor.active || actor.archivedAt || (actor.role !== "ADMIN" && actor.role !== "SUPERADMIN")) {
    throw new PhantomClaimReleaseGuardError(
      `--actor=${actorId} tiene que ser un ADMIN o SUPERADMIN activo y no archivado.`,
    );
  }
}

function emptyItem(pendingId: string): PhantomClaimReleaseItem {
  return {
    pendingId,
    outcome: "refused",
    refusals: [],
    pending: null,
    before: null,
    after: null,
    reservations: [],
    rail: null,
  };
}

/**
 * Lee y bloquea todo lo que la liberación de UN pendiente necesita, y decide.
 * No escribe. Orden global de locks: producto (KEY SHARE, el mismo candado que
 * la FK del riel nuevo tomaría después) → pendiente FOR UPDATE → reservas FOR
 * UPDATE → rieles abiertos FOR UPDATE. Los lotes no se bloquean porque no se
 * escriben.
 */
async function planRelease(tx: Tx, pendingId: string): Promise<Plan> {
  const productId = await readPendingProductId(tx, pendingId);
  if (productId) await lockProductForPendingReference(tx, productId);
  const locked = await tx.$queryRaw<Array<{ productId: string }>>`
    SELECT "productId" FROM pendings WHERE id = ${pendingId} FOR UPDATE
  `;
  if (!locked[0]) {
    return {
      item: { ...emptyItem(pendingId), refusals: [{ code: "NOT_FOUND", detail: "El pendiente no existe." }] },
      pending: null,
      rail: null,
    };
  }
  if (locked[0].productId !== productId) {
    throw new PhantomClaimConcurrencyError("El producto del pendiente cambió durante la revisión.");
  }

  const pending: PendingRow = await tx.pending.findUniqueOrThrow({
    where: { id: pendingId },
    select: {
      id: true,
      productId: true,
      quantity: true,
      status: true,
      availabilityStatus: true,
      customerStatus: true,
      inventoryReadyQuantity: true,
      reservedInventoryQuantity: true,
      invoicedQuantity: true,
      deliveredQuantity: true,
      cancelledQuantity: true,
      invoicedAt: true,
      createdById: true,
      createdAt: true,
      product: { select: { name: true, orionCode: true } },
    },
  });

  // `later_entry`: el lote de la reserva recibió una entrada en o después del
  // alta del pendiente — una llegada real, no stock histórico. La comparación
  // se hace en SQL contra la misma columna para no cruzar zonas horarias.
  const reservationRows = await tx.$queryRaw<Array<PhantomClaimReservation & { laterEntry: boolean }>>`
    SELECT pir.id, pir."batchId", pir.quantity, pir."createdAt",
           pb."batchCode", pb.quantity AS "batchQuantity",
           EXISTS (
             SELECT 1 FROM inventory_entries ie
              WHERE ie."productBatchId" = pir."batchId"
                AND ie."createdAt" >= (SELECT p."createdAt" FROM pendings p WHERE p.id = pir."pendingId")
           ) AS "laterEntry"
      FROM pending_inventory_reservations pir
      JOIN product_batches pb ON pb.id = pir."batchId"
     WHERE pir."pendingId" = ${pendingId}
     ORDER BY pir."createdAt" ASC, pir.id ASC
     FOR UPDATE OF pir
  `;
  const reservations = reservationRows.map(({ laterEntry: _laterEntry, ...row }) => row);

  // Una sola conexión por transacción interactiva: las lecturas van en serie.
  const allocations = await tx.inventoryAllocation.count({
    where: { OR: [{ pendingId }, { missingItem: { originId: pendingId } }] },
  });
  const unlinkedLaterEntries = await countUnlinkedLaterEntries(tx, pending.productId, pendingId);
  const deliveries = await tx.pendingDelivery.count({ where: { pendingId } });

  const openRailIds = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM missing_items
     WHERE "originId" = ${pendingId}
       AND status::text IN ('FALTANTE', 'PEDIDO', 'EN_BODEGA')
     ORDER BY id
     FOR UPDATE
  `;
  const openRails = await tx.missingItem.findMany({
    where: { id: { in: openRailIds.map((row) => row.id) }, status: { in: [...OPEN_RAIL_STATUSES] } },
    orderBy: { createdAt: "asc" },
    select: { id: true, productId: true, quantity: true, receivedQuantity: true, status: true },
  });

  const refusals: PhantomClaimRefusal[] = [];
  if ((TERMINAL_STATUSES as readonly string[]).includes(pending.status)) {
    refusals.push({ code: "TERMINAL", detail: `El pendiente está ${pending.status}.` });
  }
  if (deliveries > 0 || pending.deliveredQuantity > 0) {
    refusals.push({
      code: "DELIVERED",
      detail: `Tiene ${deliveries} entrega(s) registradas (${pending.deliveredQuantity} u entregadas).`,
    });
  }
  if (pending.invoicedQuantity > 0 || pending.invoicedAt !== null) {
    refusals.push({ code: "INVOICED", detail: `Ya se facturó (${pending.invoicedQuantity} u).` });
  }
  if (pending.availabilityStatus === "LLEGO_BODEGA") {
    refusals.push({
      code: "ARRIVED_AT_WAREHOUSE",
      detail: "Bodega marcó la llegada física (LLEGO_BODEGA): cargar la entrada, no liberar.",
    });
  }
  // Una llegada física parcial ("Ya llegó" sobre el faltante) deja el riel en
  // EN_BODEGA sin pasar necesariamente el pendiente a LLEGO_BODEGA: también es
  // evidencia de llegada real.
  for (const rail of openRails.filter((candidate) => candidate.status === "EN_BODEGA")) {
    refusals.push({
      code: "ARRIVED_AT_WAREHOUSE",
      detail: `El faltante ${rail.id} está EN_BODEGA (bodega marcó la llegada): cargar la entrada, no liberar.`,
    });
  }
  for (const row of reservationRows.filter((reservation) => reservation.laterEntry)) {
    refusals.push({
      code: "ENTRY_BACKED_RESERVATION",
      detail: `La reserva ${row.id} usa el lote ${row.batchCode} (${row.batchId}), que tiene una entrada creada en o después del alta del pendiente.`,
    });
  }
  if (reservations.length > 0 && unlinkedLaterEntries > 0) {
    refusals.push({
      code: "UNLINKED_LATER_ENTRY",
      detail:
        "Hay entradas del mismo producto, posteriores al alta, sin lote vinculado: no se puede descartar que respalden la reserva.",
    });
  }
  if (allocations > 0) {
    refusals.push({
      code: "ENTRY_ALLOCATION",
      detail: `Una entrada ya le asignó unidades (${allocations} asignación(es)).`,
    });
  }
  if (openRails.length > 1 || openRails.some((rail) => rail.productId !== pending.productId)) {
    refusals.push({
      code: "AMBIGUOUS_RAIL",
      detail: `Tiene ${openRails.length} faltante(s) abiertos o uno de otro producto; revisar a mano.`,
    });
  }
  const outstanding = pending.quantity - pending.deliveredQuantity - pending.cancelledQuantity;
  if (outstanding <= 0) {
    refusals.push({ code: "NOTHING_OUTSTANDING", detail: "No queda cantidad adeudada al cliente." });
  }

  const before: PhantomClaimCounters = {
    availabilityStatus: pending.availabilityStatus,
    inventoryReadyQuantity: pending.inventoryReadyQuantity,
    reservedInventoryQuantity: pending.reservedInventoryQuantity,
  };
  const summary = {
    productName: pending.product.name,
    orionCode: pending.product.orionCode,
    quantity: pending.quantity,
    status: pending.status,
    customerStatus: pending.customerStatus,
    createdAt: pending.createdAt,
  };
  if (refusals.length > 0) {
    return {
      item: { ...emptyItem(pendingId), refusals, pending: summary, before, reservations },
      pending,
      rail: null,
    };
  }

  const open = openRails[0] ?? null;
  const fromOutstanding = open ? open.quantity - open.receivedQuantity : null;
  const rail: PhantomClaimRail = open
    ? {
        action: fromOutstanding === outstanding ? "keep" : "adjust",
        missingItemId: open.id,
        status: open.status,
        fromOutstanding,
        toOutstanding: outstanding,
      }
    : { action: "create", missingItemId: null, status: "FALTANTE", fromOutstanding: null, toOutstanding: outstanding };

  const changes =
    reservations.length > 0 ||
    before.availabilityStatus !== TARGET.availabilityStatus ||
    before.inventoryReadyQuantity !== TARGET.inventoryReadyQuantity ||
    before.reservedInventoryQuantity !== TARGET.reservedInventoryQuantity ||
    rail.action !== "keep";

  return {
    item: {
      pendingId,
      outcome: changes ? "planned" : "noop",
      refusals: [],
      pending: summary,
      before,
      after: TARGET,
      reservations,
      rail,
    },
    pending,
    rail: { open: open ? { id: open.id, quantity: open.quantity, receivedQuantity: open.receivedQuantity } : null },
  };
}

/**
 * Entradas del producto creadas en o después del alta del pendiente y SIN lote
 * vinculado (anteriores a la trazabilidad de lote): no prueban ni descartan que
 * respalden la reserva, así que bloquean la liberación.
 */
async function countUnlinkedLaterEntries(tx: Tx, productId: string, pendingId: string): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM inventory_entries ie
     WHERE ie."productId" = ${productId}
       AND ie."productBatchId" IS NULL
       AND ie."createdAt" >= (SELECT p."createdAt" FROM pendings p WHERE p.id = ${pendingId})
  `;
  return rows[0]?.count ?? 0;
}

async function executeRelease(
  tx: Tx,
  plan: Plan,
  actorId: string,
  writeAudit: TransactionalAuditWriter,
): Promise<void> {
  const { item, pending } = plan;
  if (!pending || !item.rail || !item.before) {
    throw new Error("releasePhantomClaims: plan incompleto");
  }

  const reservationIds = item.reservations.map((reservation) => reservation.id);
  if (reservationIds.length > 0) {
    // Solo el ledger: la reserva nunca decrementó el lote, así que el lote no se toca.
    const deleted = await tx.pendingInventoryReservation.deleteMany({
      where: { id: { in: reservationIds }, pendingId: pending.id },
    });
    if (deleted.count !== reservationIds.length) {
      throw new PhantomClaimConcurrencyError("Las reservas cambiaron durante la liberación.");
    }
  }

  const updated = await tx.pending.updateMany({
    where: {
      id: pending.id,
      status: pending.status as never,
      availabilityStatus: pending.availabilityStatus as never,
      inventoryReadyQuantity: pending.inventoryReadyQuantity,
      reservedInventoryQuantity: pending.reservedInventoryQuantity,
      deliveredQuantity: 0,
      invoicedQuantity: 0,
    },
    data: {
      availabilityStatus: "ESPERANDO",
      inventoryReadyQuantity: 0,
      reservedInventoryQuantity: 0,
    },
  });
  if (updated.count !== 1) {
    throw new PhantomClaimConcurrencyError("El pendiente cambió durante la liberación.");
  }

  let railId = item.rail.missingItemId;
  if (item.rail.action === "create") {
    // El mismo helper y la misma atribución que el alta: la necesidad es del
    // dueño del pendiente; quién liberó queda en la auditoría.
    const created = await createMissingItem(
      {
        productId: pending.productId,
        quantity: item.rail.toOutstanding,
        originId: pending.id,
        createdById: pending.createdById,
      },
      tx,
    );
    railId = created.id;
  } else if (item.rail.action === "adjust" && plan.rail?.open) {
    await tx.missingItem.update({
      where: { id: plan.rail.open.id },
      data: { quantity: plan.rail.open.receivedQuantity + item.rail.toOutstanding },
    });
  }

  const releasedUnits = item.reservations.reduce((total, reservation) => total + reservation.quantity, 0);
  const reservationsJson = item.reservations.map((reservation) => ({
    id: reservation.id,
    batchId: reservation.batchId,
    batchCode: reservation.batchCode,
    quantity: reservation.quantity,
    createdAt: reservation.createdAt.toISOString(),
  }));
  await writeAudit(tx, {
    action: AUDIT_ACTIONS.PENDING_UPDATE,
    module: AUDIT_MODULES.PENDIENTES,
    entity: "Pending",
    entityId: pending.id,
    before: {
      ...item.before,
      reservations: reservationsJson,
      missingItem: item.rail.missingItemId
        ? { id: item.rail.missingItemId, status: item.rail.status, outstanding: item.rail.fromOutstanding }
        : null,
      repairReason: "phantom-claim-release",
    },
    after: {
      ...TARGET,
      reservations: [],
      releasedUnits,
      missingItem: { id: railId, action: item.rail.action, outstanding: item.rail.toOutstanding },
      repairReason: "phantom-claim-release",
    },
    context: { userId: actorId, channel: PHANTOM_CLAIM_RELEASE_CHANNEL },
  });
}

// --------------------------------------------------------------------------
// Formato del informe.
// --------------------------------------------------------------------------

const OUTCOME_LABEL: Record<PhantomClaimReleaseItem["outcome"], string> = {
  planned: "se liberaría",
  released: "LIBERADO",
  noop: "noop (ya liberado; no se escribe nada)",
  refused: "RECHAZADO (no se escribe nada)",
};

export function formatPhantomClaimReleaseReport(report: PhantomClaimReleaseReport): string {
  const lines: string[] = [];
  lines.push(
    report.mode === "dry-run"
      ? "==> DRY-RUN: se revisa y se informa; no se escribió nada."
      : report.applied
        ? "==> APPLY: cambios escritos (una transacción por pendiente)."
        : "==> APPLY: no se escribió nada.",
  );
  const total = report.items.length;
  report.items.forEach((item, index) => {
    lines.push("");
    const head = item.pending
      ? `${item.pending.productName}${item.pending.orionCode ? ` (${item.pending.orionCode})` : ""} · cantidad ${item.pending.quantity} · estado ${item.pending.status} · cliente ${item.pending.customerStatus} · alta ${item.pending.createdAt.toISOString()}`
      : "(sin datos)";
    lines.push(`[${index + 1}/${total}] ${item.pendingId} · ${head}`);
    lines.push(`  resultado: ${OUTCOME_LABEL[item.outcome]}`);
    for (const refusal of item.refusals) lines.push(`  rechazo ${refusal.code}: ${refusal.detail}`);
    if (item.outcome === "refused" || !item.before || !item.after || !item.rail) return;
    lines.push(`  disponibilidad: ${item.before.availabilityStatus} → ${item.after.availabilityStatus}`);
    lines.push(
      `  inventoryReadyQuantity: ${item.before.inventoryReadyQuantity} → ${item.after.inventoryReadyQuantity}`,
    );
    lines.push(
      `  reservedInventoryQuantity: ${item.before.reservedInventoryQuantity} → ${item.after.reservedInventoryQuantity}`,
    );
    if (item.reservations.length === 0) {
      lines.push("  reservas a borrar: ninguna");
    } else {
      lines.push("  reservas a borrar (la cantidad del lote NO cambia):");
      for (const reservation of item.reservations) {
        lines.push(
          `    - lote ${reservation.batchCode} (${reservation.batchId}): ${reservation.quantity} u · lote físico ${reservation.batchQuantity} u · reservada ${reservation.createdAt.toISOString()}`,
        );
      }
    }
    const rail = item.rail;
    if (rail.action === "create") lines.push(`  faltante: crear FALTANTE por ${rail.toOutstanding} u`);
    else if (rail.action === "adjust") {
      lines.push(
        `  faltante: ajustar ${rail.missingItemId} (${rail.status}) de ${rail.fromOutstanding} u a ${rail.toOutstanding} u pendientes`,
      );
    } else lines.push(`  faltante: conservar ${rail.missingItemId} (${rail.status}) por ${rail.toOutstanding} u`);
    lines.push("  aviso de disponibilidad: ninguno");
  });
  const count = (outcome: PhantomClaimReleaseItem["outcome"]) =>
    report.items.filter((item) => item.outcome === outcome).length;
  lines.push("");
  lines.push(
    `Totales: ${total} id(s) · se liberarían ${count("planned")} · liberados ${count("released")} · noop ${count("noop")} · rechazados ${count("refused")}`,
  );
  if (report.mode === "apply" && !report.applied && count("refused") > 0) {
    lines.push("Con un solo rechazo no se aplica ninguno: quitá ese id de la lista o resolvelo y repetí el dry-run.");
  }
  return lines.join("\n");
}
