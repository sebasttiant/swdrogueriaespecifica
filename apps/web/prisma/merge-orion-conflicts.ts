/**
 * WINDOW 3 — fusiona productos con el mismo número de Orión escrito distinto.
 * Corre DESPUÉS de `repair-codes`.
 *
 *   docker compose run --rm --no-deps repair-merges --actor=<user id>
 *   docker compose run --rm --no-deps \
 *     -e ORION_REPAIR_CONFIRM=apply-orion-conflict-merge \
 *     repair-merges --actor=<user id> --apply
 *
 * Sin `--apply` + confirmación exacta no escribe nada. Revisá merges,
 * bloqueados (stock en varias copias: se saltan, nunca se mueve inventario),
 * revisión manual y bloqueos de preflight antes de aplicar.
 *
 * `--actor` tiene que ser un SUPERADMIN existente, activo y no archivado (se
 * valida también en dry-run).
 *
 * Códigos de salida (los mismos que `normalize-orion-codes.ts`):
 *   0  dry-run sin bloqueos, o apply terminado
 *   1  falla inesperada
 *   2  uso inválido o guarda rechazada (actor, confirmación, argumentos)
 *   3  el preflight encontró bloqueos; apply se negó sin escribir nada
 */
import { prisma } from "@/lib/db/prisma";
import {
  exitCodeForOrionRepairError,
  parseOrionRepairCli,
} from "@/server/services/orion-code-normalization.service";
import {
  formatOrionMergeReport,
  mergeExitCode,
  mergeOrionConflicts,
} from "@/server/services/orion-conflict-merge.service";

async function main(): Promise<number> {
  const options = parseOrionRepairCli(process.argv.slice(2), process.env);
  const report = await mergeOrionConflicts(options);
  console.log(formatOrionMergeReport(report));
  return mergeExitCode(report);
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
      // El error original ya se imprimió.
    }
    process.exit(exitCodeForOrionRepairError(error));
  });
