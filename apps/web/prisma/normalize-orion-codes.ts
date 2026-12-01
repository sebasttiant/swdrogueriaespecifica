/**
 * Lleva los códigos de Orión ya cargados a su forma canónica — DRY-RUN POR
 * DEFECTO. Corre ANTES de `repair-merges`.
 *
 *   docker compose run --rm --no-deps repair-codes --actor=<user id>
 *   docker compose run --rm --no-deps \
 *     -e ORION_REPAIR_CONFIRM=apply-orion-code-normalization \
 *     repair-codes --actor=<user id> --apply
 *
 * Local:
 *   pnpm --filter @drogueria/web db:normalize:orion -- --actor=<user id>
 *
 * Sin `--apply` + confirmación exacta no escribe nada: imprime CADA renombre,
 * CADA conflicto, los códigos que van a revisión manual y los bloqueos del
 * preflight. Los conflictos —dos o más productos activos con el mismo número—
 * quedan intactos a propósito: los resuelve `repair-merges`.
 *
 * `--actor` tiene que ser un SUPERADMIN existente, activo y no archivado (se
 * valida también en dry-run). En el flujo del VPS usá
 * `scripts/run-orion-identity-repair.sh`, que encadena todo con sus guardas.
 *
 * Códigos de salida (los mismos que `merge-orion-conflicts.ts`):
 *   0  dry-run sin bloqueos, o apply terminado
 *   1  falla inesperada o corte a mitad de apply
 *   2  uso inválido o guarda rechazada (actor, confirmación, argumentos)
 *   3  el preflight encontró bloqueos; apply se negó sin escribir nada
 */
import { prisma } from "@/lib/db/prisma";
import {
  exitCodeForOrionRepairError,
  formatNormalizationReport,
  normalizationExitCode,
  normalizeOrionCodes,
  parseOrionRepairCli,
} from "@/server/services/orion-code-normalization.service";

async function main(): Promise<number> {
  const options = parseOrionRepairCli(process.argv.slice(2), process.env);
  const report = await normalizeOrionCodes(options);
  console.log(formatNormalizationReport(report));
  return normalizationExitCode(report);
}

main()
  .then(async (exitCode) => {
    await prisma.$disconnect();
    process.exit(exitCode);
  })
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    try {
      await prisma.$disconnect();
    } catch {
      // El error original ya se imprimió y es el que guía la operación.
    }
    process.exit(exitCodeForOrionRepairError(error));
  });
