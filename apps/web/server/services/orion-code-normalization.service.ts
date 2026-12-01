import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";
import { prisma } from "@/lib/db/prisma";
import {
  canonicalOrionCode,
  findCaseOnlyOrionCollisions,
  orionRepairGroupKey,
} from "@/server/domain/catalog/orion-code";
import {
  recordAuditInTransaction,
  type TransactionalAuditWriter,
} from "@/server/services/transactional-audit.service";

// --------------------------------------------------------------------------
// Lleva los códigos de Orión ya cargados a su forma canónica — DRY-RUN POR
// DEFECTO.
//
// Es la contraparte histórica de `normalizeOrionCode`: esa impide que nazcan
// más grafías, esta arregla las que ya están. Las dos tienen que salir juntas.
// Desplegar la primera sin correr la segunda deja al sistema guardando
// `A20956` mientras el catálogo todavía dice `a-20956`, y la búsqueda exacta
// deja de encontrar lo que antes encontraba.
//
// Hace UNA cosa y se niega a hacer la otra:
//
//   renombra   cuando el código canónico está libre. Es mecánico: el producto
//              es el mismo, cambia cómo se escribe su identidad.
//   NO fusiona cuando el canónico ya lo tiene otro producto. Ahí hay dos filas
//              que son el mismo producto de Orión, y decidir cuál sobrevive
//              exige mirar stock, pendientes y faltantes de cada una. Eso es
//              trabajo de `repair-product-identity`, con su manifiesto
//              revisado por una persona.
//
// Esa frontera no es prolijidad: fusionar mal junta dos inventarios en uno y
// no se puede deshacer.
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// Guardas COMPARTIDAS por `repair-codes` y `repair-merges`.
//
// Las dos herramientas escriben identidad de catálogo y su único rollback es
// restaurar la base entera. Por eso, antes de leer o escribir:
//
//   responsable   `--actor` tiene que ser un SUPERADMIN existente, activo y no
//                 archivado — en dry-run TAMBIÉN. Antes solo se exigía que no
//                 estuviera vacío: un id inventado pasaba el dry-run y reventaba
//                 recién en apply contra la FK de `audit_logs.userId`, con los
//                 lotes anteriores ya escritos.
//   confirmación  `--apply` solo no alcanza: además
//                 `ORION_REPAIR_CONFIRM=<valor exacto de ESA herramienta>`. Un
//                 `--apply` pegado de otro comando no escribe nada.
//   preflight     todo lo que se puede predecir que fallará al escribir
//                 (P2002 sobre el código canónico, incluido el que ocupa un
//                 producto INACTIVO) se calcula ANTES de la primera escritura;
//                 con un solo bloqueo, apply se niega entero.
//
// Códigos de salida (iguales en las dos herramientas):
//   0  dry-run sin bloqueos, o apply terminado
//   1  falla inesperada (base, red, corte a mitad de apply)
//   2  uso inválido o guarda rechazada (actor, confirmación, argumentos)
//   3  el preflight encontró bloqueos: el dry-run los lista y apply se niega
//      sin escribir nada
// --------------------------------------------------------------------------

export const ORION_REPAIR_EXIT = { OK: 0, FAILED: 1, USAGE: 2, BLOCKED: 3 } as const;

export const ORION_REPAIR_CONFIRM_ENV = "ORION_REPAIR_CONFIRM";

/** Un valor por herramienta: la confirmación de una no autoriza a la otra. */
export const ORION_REPAIR_CONFIRMATIONS = {
  codes: "apply-orion-code-normalization",
  merges: "apply-orion-conflict-merge",
  stockMerges: "apply-orion-stock-consolidation",
} as const;

export type OrionRepairTool = keyof typeof ORION_REPAIR_CONFIRMATIONS;

/** Guarda rechazada: no se leyó el catálogo ni se escribió nada. Salida 2. */
export class OrionRepairGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrionRepairGuardError";
  }
}

export function exitCodeForOrionRepairError(error: unknown): number {
  return error instanceof OrionRepairGuardError
    ? ORION_REPAIR_EXIT.USAGE
    : ORION_REPAIR_EXIT.FAILED;
}

export type OrionRepairCliOptions = {
  actorId: string;
  apply: boolean;
  confirmation: string | undefined;
};

/**
 * Lee la línea de comandos de las dos herramientas. Falla cerrado ante
 * cualquier argumento desconocido: un `--aply` mal tipeado no puede pasar por
 * un dry-run silencioso ni por otra cosa.
 */
export function parseOrionRepairCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): OrionRepairCliOptions {
  let actorId: string | undefined;
  let apply = false;
  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg.startsWith("--actor=")) actorId = arg.slice("--actor=".length).trim();
    else throw new OrionRepairGuardError(`Argumento desconocido: ${arg}. Uso: --actor=<user id> [--apply]`);
  }
  if (!actorId) {
    throw new OrionRepairGuardError(
      "Falta --actor=<user id>: el SUPERADMIN que firma cada cambio en la auditoría.",
    );
  }
  return { actorId, apply, confirmation: env[ORION_REPAIR_CONFIRM_ENV] };
}

/** `--apply` exige la confirmación exacta de ESTA herramienta. */
export function assertOrionRepairConfirmation(
  tool: OrionRepairTool,
  apply: boolean,
  confirmation: string | undefined,
): void {
  if (!apply) return;
  const expected = ORION_REPAIR_CONFIRMATIONS[tool];
  if (confirmation !== expected) {
    throw new OrionRepairGuardError(
      `--apply exige ${ORION_REPAIR_CONFIRM_ENV}=${expected}. No se leyó ni se escribió nada.`,
    );
  }
}

/**
 * El responsable tiene que existir y poder firmar: SUPERADMIN, activo y no
 * archivado. Se valida en dry-run también, para que el plan revisado sea el
 * mismo que después se aplica.
 */
export async function assertOrionRepairActor(actorId: string): Promise<void> {
  const actor = await prisma.user.findUnique({
    where: { id: actorId },
    select: { id: true, role: true, active: true, archivedAt: true },
  });
  if (!actor) {
    throw new OrionRepairGuardError(`--actor=${actorId} no existe en la base.`);
  }
  if (actor.role !== "SUPERADMIN" || !actor.active || actor.archivedAt) {
    throw new OrionRepairGuardError(
      `--actor=${actorId} tiene que ser un SUPERADMIN activo y no archivado.`,
    );
  }
}

/** Un efecto que se puede predecir que fallará al escribir. */
export type OrionRepairBlocker = {
  kind: "CANONICAL_HELD_BY_INACTIVE" | "CANONICAL_HELD_BY_OTHER" | "DUPLICATE_TARGET";
  /** El producto (o sobreviviente) que necesita el código. */
  productId: string;
  /** El código canónico que haría chocar el índice único. */
  code: string;
  /** Quién lo ocupa hoy. */
  holderId: string;
  message: string;
};

export type OrionCodeHolder = { id: string; orionCode: string; active: boolean };

/**
 * Predice el P2002: el código destino ya lo ocupa una fila que la operación no
 * libera. `allowedHolderIds` son las filas que SÍ se liberan o son el propio
 * destino (en un merge, el grupo entero).
 */
export function canonicalCollision(
  productId: string,
  code: string,
  holders: ReadonlyMap<string, OrionCodeHolder>,
  allowedHolderIds: ReadonlySet<string>,
): OrionRepairBlocker | null {
  const holder = holders.get(code);
  if (!holder || allowedHolderIds.has(holder.id)) return null;
  const state = holder.active ? "activo" : "INACTIVO";
  return {
    kind: holder.active ? "CANONICAL_HELD_BY_OTHER" : "CANONICAL_HELD_BY_INACTIVE",
    productId,
    code,
    holderId: holder.id,
    message:
      `${productId} necesita ${code}, pero ya lo tiene el producto ${state} ${holder.id}. ` +
      "Escribirlo rompería el índice único (P2002); decidilo a mano antes de aplicar.",
  };
}

export type OrionManualReviewCluster = {
  /** El código en mayúsculas que comparten. */
  key: string;
  products: { productId: string; name: string; currentCode: string }[];
};

/** Las líneas comunes a los dos informes para revisión manual y preflight. */
export function formatOrionGuardSections(
  manualReview: readonly OrionManualReviewCluster[],
  blockers: readonly OrionRepairBlocker[],
): string[] {
  const lines = [
    "",
    `revisión manual — códigos fuera de convención que solo difieren en mayúsculas (${manualReview.length}):`,
  ];
  for (const cluster of manualReview) {
    const copias = cluster.products
      .map((product) => `${product.productId}=${product.currentCode}`)
      .join(" | ");
    lines.push(`  - ${cluster.key}: ${copias}`);
  }
  if (manualReview.length === 0) lines.push("  (ninguno)");

  lines.push("", `bloqueos de preflight (${blockers.length}):`);
  for (const blocker of blockers) lines.push(`  - [${blocker.kind}] ${blocker.message}`);
  if (blockers.length === 0) lines.push("  (ninguno)");
  return lines;
}

export type NormalizationPlanEntry = {
  productId: string;
  name: string;
  currentCode: string;
  canonicalCode: string;
};

export type NormalizationConflict = {
  /** El número de Orión que más de un producto se disputa. */
  core: string;
  /** Las filas que lo comparten, con el código tal como está hoy. */
  products: { productId: string; name: string; currentCode: string }[];
};

export type NormalizationReport = {
  /** Renombres que se pueden aplicar sin tocar a nadie más. */
  renames: NormalizationPlanEntry[];
  /** Grupos que exigen una decisión humana: quedan intactos. */
  conflicts: NormalizationConflict[];
  /** Fuera de convención, distintos solo en mayúsculas: no se agrupan ni tocan. */
  manualReview: OrionManualReviewCluster[];
  /** Lo que haría fallar el apply a mitad de camino. Con uno, apply se niega. */
  blockers: OrionRepairBlocker[];
  /** Ya estaban en forma canónica. */
  untouched: number;
  applied: boolean;
  /** Se pidió apply y el preflight lo rechazó sin escribir nada. */
  refused: boolean;
};

type CodedProduct = {
  id: string;
  name: string;
  orionCode: string;
  active: boolean;
};

/** El renombre se cortó a mitad de camino: lo ya hecho quedó escrito. */
export class OrionRepairAbortedError extends Error {
  constructor(message: string, readonly appliedSoFar: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OrionRepairAbortedError";
  }
}

/**
 * Calcula el plan y, solo con `apply` + confirmación exacta + preflight
 * limpio, lo escribe.
 *
 * Cada renombre va en su propia transacción con su asiento de auditoría. Lo
 * que antes podía cortarlo a mitad de camino —un INACTIVO que ya tenía el
 * código canónico, P2002— ahora se detecta en el preflight, antes de la
 * primera escritura. Si aun así algo falla (alguien escribió fuera de la
 * ventana), el error dice cuántos quedaron hechos.
 */
export async function normalizeOrionCodes(
  options: { apply?: boolean; actorId: string; confirmation?: string },
  deps: { writeAudit?: TransactionalAuditWriter } = {},
): Promise<NormalizationReport> {
  const writeAudit = deps.writeAudit ?? recordAuditInTransaction;
  const apply = options.apply === true;

  assertOrionRepairConfirmation("codes", apply, options.confirmation);
  await assertOrionRepairActor(options.actorId);

  // TODAS las filas con código: un producto inactivo también ocupa el índice
  // único de `orionCode`, y es justo el que el plan anterior no veía.
  const coded = (await prisma.product.findMany({
    where: { orionCode: { not: null } },
    select: { id: true, name: true, orionCode: true, active: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  })) as CodedProduct[];

  const holders = new Map<string, OrionCodeHolder>(
    coded.map((product) => [product.orionCode, product]),
  );
  const activeProducts = coded.filter((product) => product.active);

  // Fuera de convención y distintos solo en mayúsculas: no se adivina.
  const caseOnly = findCaseOnlyOrionCollisions(activeProducts);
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

  // Agrupar ANTES de planear: un renombre solo es seguro cuando su identidad
  // no la reclama nadie más.
  const byKey = new Map<string, CodedProduct[]>();
  for (const product of activeProducts) {
    if (inManualReview.has(product.id)) continue;
    const key = orionRepairGroupKey(product.orionCode);
    const group = byKey.get(key);
    if (group) group.push(product);
    else byKey.set(key, [product]);
  }

  const renames: NormalizationPlanEntry[] = [];
  const conflicts: NormalizationConflict[] = [];
  const blockers: OrionRepairBlocker[] = [];
  const claimedTargets = new Map<string, string>();
  let untouched = 0;

  for (const [core, group] of byKey) {
    if (group.length > 1) {
      conflicts.push({
        core,
        products: group.map((product) => ({
          productId: product.id,
          name: product.name,
          currentCode: product.orionCode,
        })),
      });
      continue;
    }

    const product = group[0];
    if (!product) continue;
    const canonical = canonicalOrionCode(product.orionCode);
    if (canonical === product.orionCode) {
      untouched += 1;
      continue;
    }

    const collision = canonicalCollision(
      product.id,
      canonical,
      holders,
      new Set([product.id]),
    );
    if (collision) blockers.push(collision);
    const previousClaim = claimedTargets.get(canonical);
    if (previousClaim) {
      blockers.push({
        kind: "DUPLICATE_TARGET",
        productId: product.id,
        code: canonical,
        holderId: previousClaim,
        message: `${product.id} y ${previousClaim} se renombrarían los dos a ${canonical}.`,
      });
    } else {
      claimedTargets.set(canonical, product.id);
    }

    renames.push({
      productId: product.id,
      name: product.name,
      currentCode: product.orionCode,
      canonicalCode: canonical,
    });
  }

  const plan = { renames, conflicts, manualReview, blockers, untouched };
  if (!apply) return { ...plan, applied: false, refused: false };
  if (blockers.length > 0) return { ...plan, applied: false, refused: true };

  let appliedSoFar = 0;
  for (const entry of renames) {
    try {
      await prisma.$transaction(async (tx) => {
        // Compare-and-set sobre el código que planeamos: si cambió desde que se
        // calculó el plan, esta fila se salta en vez de pisar lo que haya.
        const { count } = await tx.product.updateMany({
          where: { id: entry.productId, orionCode: entry.currentCode },
          data: {
            orionCode: entry.canonicalCode,
            identityVersion: { increment: 1 },
          },
        });
        if (count !== 1) {
          throw new Error(
            `El producto ${entry.productId} cambió su código durante la normalización.`,
          );
        }

        await writeAudit(tx, {
          // Es una CORRECCIÓN de grafía sobre el mismo producto, no mudar un
          // código de un producto a otro: por eso `SKU_ORION_FIX` y no RELINK.
          action: AUDIT_ACTIONS.SKU_ORION_FIX,
          module: AUDIT_MODULES.PRODUCTOS,
          entity: "Product",
          entityId: entry.productId,
          before: { orionCode: entry.currentCode },
          after: { orionCode: entry.canonicalCode, reason: "ORION_CANONICAL_FORM" },
          context: { userId: options.actorId },
        });
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new OrionRepairAbortedError(
        `Normalización cortada en ${entry.productId} (${entry.currentCode} -> ${entry.canonicalCode}) ` +
          `tras ${appliedSoFar} de ${renames.length} renombres ya escritos: ${detail}`,
        appliedSoFar,
        { cause: error },
      );
    }
    appliedSoFar += 1;
  }

  return { ...plan, applied: true, refused: false };
}

/** 0 si el plan es aplicable o se aplicó; 3 si el preflight encontró bloqueos. */
export function normalizationExitCode(report: NormalizationReport): number {
  return report.blockers.length > 0 ? ORION_REPAIR_EXIT.BLOCKED : ORION_REPAIR_EXIT.OK;
}

/** El informe en texto, con CADA id: es lo que se compara antes de aplicar. */
export function formatNormalizationReport(report: NormalizationReport): string {
  const estado = report.applied ? "aplicado" : report.refused ? "rechazado" : "plan";
  const lines: string[] = [
    `Estado: ${estado}`,
    "",
    `ya canónicos: ${report.untouched}`,
    `renombres (${report.renames.length}):`,
  ];

  for (const entry of report.renames) {
    lines.push(`  - ${entry.productId}  ${entry.currentCode} -> ${entry.canonicalCode}`);
  }
  if (report.renames.length === 0) lines.push("  (ninguno)");

  lines.push("", `conflictos que NO se tocan (${report.conflicts.length}):`);
  for (const conflict of report.conflicts) {
    const copias = conflict.products.map((product) => product.currentCode).join(" | ");
    lines.push(`  - nº ${conflict.core}: ${copias}`);
  }
  if (report.conflicts.length === 0) lines.push("  (ninguno)");

  lines.push(...formatOrionGuardSections(report.manualReview, report.blockers));

  lines.push(
    "",
    `totales: renombres=${report.renames.length} conflictos=${report.conflicts.length} ` +
      `revisión-manual=${report.manualReview.length} bloqueos=${report.blockers.length} ` +
      `ya-canónicos=${report.untouched}`,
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
      `  --apply exige además ${ORION_REPAIR_CONFIRM_ENV}=${ORION_REPAIR_CONFIRMATIONS.codes} y un preflight sin bloqueos.`,
    );
  } else if (report.conflicts.length > 0) {
    lines.push(
      "",
      "Los conflictos quedaron intactos: son productos repetidos y los resuelve",
      "`repair-merges` (después de este paso) o una persona con `db:repair:identidad`.",
    );
  }

  return lines.join("\n");
}
