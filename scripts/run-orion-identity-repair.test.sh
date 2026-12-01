#!/usr/bin/env bash
# Contrato de scripts/run-orion-identity-repair.sh sin Docker, sin git real y
# sin base: `docker`, `git` y `hostname` son dobles que registran cada llamada.
# Lo que se fija es lo que el flujo tiene PROHIBIDO hacer cuando falta una
# precondición: tocar Docker (ni siquiera detener web).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SCRIPT="$ROOT/scripts/run-orion-identity-repair.sh"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_contains() {
  grep -Fq -- "$2" "$1" || fail "$1 no contiene: $2"
}

# --- Contrato estático -----------------------------------------------------
assert_contains apps/web/Dockerfile 'FROM builder AS repair-codes'
assert_contains apps/web/Dockerfile 'ENTRYPOINT ["node_modules/.bin/tsx", "prisma/normalize-orion-codes.ts"]'
assert_contains apps/web/Dockerfile 'FROM builder AS repair-merges'
assert_contains apps/web/Dockerfile 'ENTRYPOINT ["node_modules/.bin/tsx", "prisma/merge-orion-conflicts.ts"]'
assert_contains docker-compose.yml 'target: repair-codes'
assert_contains docker-compose.yml 'target: repair-merges'
assert_contains deploy.sh '"$REPAIR_CODES_SERVICE"'
assert_contains deploy.sh '"$REPAIR_MERGES_SERVICE"'
assert_contains docs/runbook-reparacion-identidad-pendientes.md './scripts/run-orion-identity-repair.sh'
assert_contains docs/runbook-reparacion-identidad-pendientes.md 'CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair'
if grep -Fq 'repair-claims' "$SCRIPT"; then fail 'el flujo menciona repair-claims'; fi
# La confirmación del contenedor nunca debe salir del .env: si viviera en
# `environment:` de compose, un valor olvidado ahí autorizaría todo apply.
if grep -Fq 'ORION_REPAIR_CONFIRM' docker-compose.yml; then
  fail 'docker-compose.yml no debe inyectar ORION_REPAIR_CONFIRM'
fi

# --- Dobles ----------------------------------------------------------------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/app" "$TMP/backups"
: > "$TMP/app/.env"
printf 'backup-de-prueba\n' > "$TMP/backups/b.tar.gz"
(cd "$TMP/backups" && sha256sum b.tar.gz > b.tar.gz.sha256)
printf 'otro-backup\n' > "$TMP/backups/bad.tar.gz"
printf '%064d  bad.tar.gz\n' 0 > "$TMP/backups/bad.tar.gz.sha256"
printf 'sin-sidecar\n' > "$TMP/backups/nosum.tar.gz"
SHA="$(printf 'a%.0s' {1..40})"

cat > "$TMP/bin/hostname" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "${FAKE_HOST:-vps-pruebas}"
SH
cat > "$TMP/bin/git" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *"rev-parse HEAD"*) printf '%s\n' "${FAKE_HEAD:?}" ;;
  *"status --porcelain"*) printf '%s' "${FAKE_STATUS:-}" ;;
  *) exit 1 ;;
esac
SH
cat > "$TMP/bin/docker" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
case "$*" in
  "compose build"*) exit 0 ;;
  *"compose ps -q"*) printf 'cid\n' ;;
  inspect*) printf '%s\n' "${FAKE_HEALTH:-healthy}" ;;
  *"compose exec -T postgres"*)
    cat > /dev/null
    n="$(cat "$SNAPS" 2>/dev/null || printf 0)"; n=$((n + 1)); printf '%s' "$n" > "$SNAPS"
    if [ "$n" -ge 2 ] && [ -n "${FAKE_SNAPSHOT_AFTER:-}" ]; then
      printf '%s\n' "$FAKE_SNAPSHOT_AFTER"
    else
      printf 'products=10|batch_rows=4|batch_qty=100|lot_on_hand=50|reservations=2|reserved_qty=8|allocations=3|allocated_qty=9|entries=4|pendings=7|missing_items=3\n'
    fi
    ;;
  *"repair-codes"*"--apply"*) exit "${FAKE_CODES_APPLY_EXIT:-0}" ;;
  *"repair-codes"*) exit "${FAKE_CODES_DRY_EXIT:-0}" ;;
  *"repair-merges"*"--apply"*) exit "${FAKE_MERGES_APPLY_EXIT:-0}" ;;
  *"repair-merges"*) exit "${FAKE_MERGES_DRY_EXIT:-0}" ;;
  *) exit 0 ;;
esac
SH
chmod +x "$TMP/bin/"*

# Cada corrida empieza con el registro vacío y devuelve su código de salida en
# $STATUS y su salida en $OUT, sin abortar el test.
run() {
  : > "$TMP/calls"
  rm -f "$TMP/snaps"
  set +e
  OUT="$(
    env PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" SNAPS="$TMP/snaps" APP_DIR="$TMP/app" \
      HEALTH_TIMEOUT=5 FAKE_HEAD="${FAKE_HEAD:-$SHA}" \
      DEPLOY_TARGET="${DEPLOY_TARGET-vps-pruebas}" EXPECTED_SHA="${EXPECTED_SHA-$SHA}" \
      BACKUP_FILE="${BACKUP_FILE-$TMP/backups/b.tar.gz}" \
      "$@" bash "$SCRIPT" "${ARGS[@]}" 2>&1
  )"
  STATUS=$?
  set -e
}
calls() { cat "$TMP/calls"; }
no_docker() { [ ! -s "$TMP/calls" ] || fail "$1: tocó Docker: $(calls | head -3)"; }
expect_status() { [ "$STATUS" -eq "$1" ] || fail "$2: salida $STATUS, se esperaba $1. $OUT"; }

ARGS=(sa-1)

# --- Guardas: fallan cerrado ANTES de tocar Docker -------------------------
ARGS=(); run; expect_status 2 'sin actor'; no_docker 'sin actor'
ARGS=(sa-1 --aply); run; expect_status 2 'modo desconocido'; no_docker 'modo desconocido'
ARGS=(sa-1)

DEPLOY_TARGET='' run; expect_status 2 'sin DEPLOY_TARGET'; no_docker 'sin DEPLOY_TARGET'
DEPLOY_TARGET='otro-host' run; expect_status 1 'host equivocado'; no_docker 'host equivocado'
EXPECTED_SHA='' run; expect_status 2 'sin EXPECTED_SHA'; no_docker 'sin EXPECTED_SHA'
EXPECTED_SHA='abc' run; expect_status 2 'EXPECTED_SHA corto'; no_docker 'EXPECTED_SHA corto'
FAKE_HEAD="$(printf 'b%.0s' {1..40})" run; expect_status 1 'commit distinto'; no_docker 'commit distinto'
run FAKE_STATUS=' M deploy.sh'; expect_status 1 'árbol sucio'; no_docker 'árbol sucio'
BACKUP_FILE='' run; expect_status 2 'sin backup'; no_docker 'sin backup'
BACKUP_FILE="$TMP/backups/no-existe.tar.gz" run; expect_status 1 'backup inexistente'; no_docker 'backup inexistente'
BACKUP_FILE="$TMP/backups/nosum.tar.gz" run; expect_status 1 'backup sin .sha256'; no_docker 'backup sin .sha256'
BACKUP_FILE="$TMP/backups/bad.tar.gz" run; expect_status 1 'checksum que no coincide'; no_docker 'checksum malo'

ARGS=(sa-1 --apply)
run; expect_status 2 'apply sin confirmación'; no_docker 'apply sin confirmación'
run CONFIRM_ORION_IDENTITY_REPAIR=apply; expect_status 2 'apply con confirmación parecida'; no_docker 'confirmación parecida'
ARGS=(sa-1)

run FAKE_HOST=vpsovhcloudilasesorias DEPLOY_TARGET=vpsovhcloudilasesorias
expect_status 2 'producción sin aprobación explícita'; no_docker 'producción sin aprobación'

# --- Dry-run: orden, solo lectura y web de vuelta --------------------------
run
expect_status 0 'dry-run limpio'
printf '%s' "$OUT" | grep -Fq 'DRY-RUN' || fail 'no anuncia dry-run'
calls | grep -Fq -- '--apply' && fail 'el dry-run pasó --apply'
calls | grep -Fq 'ORION_REPAIR_CONFIRM' && fail 'el dry-run pasó la confirmación'
calls | grep -Fq 'repair-claims' && fail 'invocó repair-claims'
ORDER="$(calls | grep -nE 'compose (build|stop|run|up)' | cut -d: -f2-)"
printf '%s\n' "$ORDER" | sed -n 1p | grep -Fq 'compose build repair-codes repair-merges' || fail "no construye primero: $ORDER"
printf '%s\n' "$ORDER" | sed -n 2p | grep -Fq 'compose stop web' || fail "no detiene web antes de leer: $ORDER"
printf '%s\n' "$ORDER" | sed -n 3p | grep -Fq 'repair-codes --actor=sa-1' || fail "repair-codes no va primero: $ORDER"
printf '%s\n' "$ORDER" | sed -n 4p | grep -Fq 'repair-merges --actor=sa-1 --consolidate-stock' || fail "repair-merges no previsualiza la consolidación: $ORDER"
printf '%s\n' "$ORDER" | sed -n 5p | grep -Fq 'compose up -d --no-deps --no-recreate web' || fail "no reinicia web sin recrearla: $ORDER"

FAKE_CODES_DRY_EXIT=3 run
expect_status 3 'bloqueos en repair-codes'
calls | grep -E 'compose run .*repair-merges' >/dev/null && fail 'siguió a repair-merges con bloqueos'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' || fail 'no reinició web tras un dry-run bloqueado'

FAKE_MERGES_DRY_EXIT=3 run
expect_status 3 'bloqueos en repair-merges'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' || fail 'no reinició web tras bloqueos de merges'

FAKE_CODES_DRY_EXIT=2 run
expect_status 1 'actor rechazado por la herramienta'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' || fail 'no reinició web tras una guarda de la herramienta'

# --- Apply -----------------------------------------------------------------
ARGS=(sa-1 --apply)
run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair
expect_status 0 'apply limpio'
APPLY_ORDER="$(calls | grep -E 'compose run' | cut -d' ' -f3-)"
printf '%s\n' "$APPLY_ORDER" | sed -n 3p | grep -Fq 'ORION_REPAIR_CONFIRM=apply-orion-code-normalization repair-codes --actor=sa-1 --apply' \
  || fail "repair-codes --apply no va antes que merges: $APPLY_ORDER"
printf '%s\n' "$APPLY_ORDER" | sed -n 4p | grep -Fq 'ORION_REPAIR_CONFIRM=apply-orion-stock-consolidation repair-merges --actor=sa-1 --consolidate-stock --apply' \
  || fail "repair-merges no aplica la consolidación protegida: $APPLY_ORDER"
printf '%s' "$OUT" | grep -Fq "bash scripts/restore-data.sh '$TMP/backups/b.tar.gz'" || fail 'no imprime el rollback exacto'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' || fail 'no reinició web tras apply limpio'

run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair FAKE_HEALTH=unhealthy
expect_status 1 'web no vuelve healthy tras apply'
UP_LINE="$(calls | grep -n 'compose up -d --no-deps --no-recreate web' | tail -1 | cut -d: -f1)"
STOP_LINE="$(calls | grep -n 'compose stop web' | tail -1 | cut -d: -f1)"
[ -n "$UP_LINE" ] && [ -n "$STOP_LINE" ] && [ "$STOP_LINE" -gt "$UP_LINE" ] ||
  fail 'no volvió a detener web después de un health check rojo'
printf '%s' "$OUT" | grep -Fq 'queda DETENIDA' || fail 'no informa aislamiento tras health check rojo'

run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair \
  FAKE_SNAPSHOT_AFTER='products=10|batch_rows=4|batch_qty=99|lot_on_hand=50|reservations=2|reserved_qty=8|allocations=3|allocated_qty=9|entries=4|pendings=7|missing_items=3'
expect_status 1 'stock cambiado tras apply'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' && fail 'reinició web con postchecks rojos'
printf '%s' "$OUT" | grep -Fq "bash scripts/restore-data.sh '$TMP/backups/b.tar.gz'" || fail 'no imprime rollback tras postcheck rojo'

run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair FAKE_CODES_APPLY_EXIT=1
expect_status 1 'repair-codes falló en apply'
calls | grep -E 'repair-merges.*--apply' >/dev/null && fail 'siguió a merges tras fallar codes'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' && fail 'reinició web tras un apply fallido'

run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair FAKE_MERGES_APPLY_EXIT=3
expect_status 3 'grupos fallidos durante el apply de merges'
calls | grep -Fq 'compose up -d --no-deps --no-recreate web' && fail 'reinició web tras grupos fallidos en apply'
printf '%s' "$OUT" | grep -Fq "bash scripts/restore-data.sh '$TMP/backups/b.tar.gz'" || fail 'no imprime rollback tras grupos fallidos en apply'
printf '%s' "$OUT" | grep -Fq 'fallaron durante apply' || fail 'no informa que hubo grupos fallidos durante apply'
printf '%s' "$OUT" | grep -Fq 'No se escribió nada en este paso' && fail 'afirma que no se escribió nada tras un apply parcial'

run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair FAKE_CODES_DRY_EXIT=3
expect_status 3 'apply con bloqueos en el dry-run previo'
calls | grep -Fq -- '--apply' && fail 'aplicó pese a bloqueos del dry-run'

run CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair \
  FAKE_HOST=vpsovhcloudilasesorias DEPLOY_TARGET=vpsovhcloudilasesorias \
  ORION_REPAIR_PRODUCTION_APPROVED=approved-after-test-vps-validation
expect_status 0 'producción con aprobación explícita'

printf 'OK: orion identity repair flow contract\n'
