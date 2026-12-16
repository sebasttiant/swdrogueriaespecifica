/**
 * S9 — libera reservas fantasma de una lista EXPLÍCITA de pendientes, elegida
 * después de verificar físicamente en bodega. DRY-RUN POR DEFECTO.
 *
 *   docker compose run --rm --no-deps \
 *     -e DEPLOY_TARGET=<hostname> -e HOST_HOSTNAME="$(hostname)" \
 *     release-phantom-claims --actor=<user id> --pendings=<id>,<id>
 *
 *   docker compose run --rm --no-deps \
 *     -e DEPLOY_TARGET=<hostname> -e HOST_HOSTNAME="$(hostname)" \
 *     -e CONFIRM_REPAIR_APPLY=apply-phantom-claim-release \
 *     release-phantom-claims --actor=<user id> --pendings=<id>,<id> --apply
 *
 * Runbook: docs/runbook-liberar-reservas-fantasma.md
 *
 * Códigos de salida:
 *   0  dry-run sin rechazos, o apply terminado sin rechazos (incluye noop)
 *   1  falla inesperada, o el host no coincide con DEPLOY_TARGET
 *   2  uso inválido o guarda rechazada (actor, ids, DEPLOY_TARGET, confirmación)
 *   3  algún id fue rechazado; con --apply en la revisión previa no se escribió
 *      NINGUNO
 */
import { prisma } from "@/lib/db/prisma";
import {
  exitCodeForPhantomClaimReleaseError,
  formatPhantomClaimReleaseReport,
  parsePhantomClaimReleaseCli,
  phantomClaimReleaseExitCode,
  releasePhantomClaims,
} from "@/server/services/phantom-claim-release.service";

async function main(): Promise<number> {
  const input = parsePhantomClaimReleaseCli(process.argv.slice(2), process.env);
  const report = await releasePhantomClaims(input);
  console.log(formatPhantomClaimReleaseReport(report));
  return phantomClaimReleaseExitCode(report);
}

main()
  .then(async (exitCode) => {
    await prisma.$disconnect();
    process.exit(exitCode);
  })
  .catch(async (error) => {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    try {
      await prisma.$disconnect();
    } catch {
      // El error original ya se imprimió.
    }
    process.exit(exitCodeForPhantomClaimReleaseError(error));
  });
