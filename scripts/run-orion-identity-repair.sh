#!/usr/bin/env bash
# ==========================================================================
# Reparación de identidad Orión — flujo acotado para el VPS de PRUEBAS.
#
#   repair-codes (renombres a A+número)  →  repair-merges (mismo número)
#
# DRY-RUN por defecto. Falla cerrado ante cualquier precondición faltante y
# NUNCA toca Docker antes de verificarlas todas:
#
#   1. host     DEPLOY_TARGET == hostname (coincidencia exacta)
#   2. commit   EXPECTED_SHA (40 hex) == HEAD, árbol limpio (la imagen se
#               construye con COPY . .)
#   3. backup   BACKUP_FILE de scripts/backup-data.sh + su .sha256 hermano,
#               verificado acá. Es el único rollback: restaura la base ENTERA.
#   4. apply    --apply + CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair
#   5. prod     un host de PRODUCTION_HOSTS exige además
#               ORION_REPAIR_PRODUCTION_APPROVED=approved-after-test-vps-validation
#               (detener web en producción ya es una ventana de mantenimiento)
#
# Después: construye las dos imágenes, detiene web, toma una foto de conteos y
# stock, corre los dos dry-runs (si alguno informa bloqueos, termina ahí sin
# escribir), y solo en apply escribe codes y luego merges. Postchecks: total de
# productos, stock legado, stock canónico, pendientes y faltantes IGUALES a la
# foto previa. Con todo verde reinicia web; si algo falla DESPUÉS de empezar a
# escribir, web queda detenida y se imprime el comando de rollback exacto.
#
# Nunca invoca la reconciliación de reclamos de pendientes. La consolidación
# mueve cada ProductBatch conservando id y cantidad; por eso reservas y
# asignaciones siguen apuntando al mismo lote. Un `SIN LOTE` repetido recibe un
# sufijo determinista antes de cambiar de producto.
#
# Códigos de salida:
#   0  dry-run limpio, o apply aplicado con postchecks verdes
#   1  precondición del entorno incumplida o falla (host, commit, backup,
#      herramienta, postcheck)
#   2  uso inválido o guarda de confirmación/aprobación faltante
#   3  el preflight de una herramienta encontró bloqueos (no se escribió
#      nada), o el APPLY de merges informó grupos fallidos: los grupos
#      anteriores pueden haber quedado escritos, web queda detenida y se
#      imprime el rollback
# ==========================================================================
set -Eeuo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DEPLOY_TARGET="${DEPLOY_TARGET:-}"
EXPECTED_SHA="${EXPECTED_SHA:-}"
EXPECTED_SHA="${EXPECTED_SHA,,}"
BACKUP_FILE="${BACKUP_FILE:-}"
CONFIRM_ORION_IDENTITY_REPAIR="${CONFIRM_ORION_IDENTITY_REPAIR:-}"
PRODUCTION_HOSTS="${PRODUCTION_HOSTS:-vpsovhcloudilasesorias}"
ORION_REPAIR_PRODUCTION_APPROVED="${ORION_REPAIR_PRODUCTION_APPROVED:-}"
WEB_SERVICE="${WEB_SERVICE:-web}"
DB_SERVICE="${DB_SERVICE:-postgres}"
CODES_SERVICE="repair-codes"
MERGES_SERVICE="repair-merges"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"

readonly FLOW_CONFIRMATION="apply-orion-identity-repair"
readonly PRODUCTION_APPROVAL="approved-after-test-vps-validation"
# Valores que exige cada herramienta dentro del contenedor (ver
# orion-code-normalization.service.ts). Viajan con `docker compose run -e`, por
# invocación: nunca desde el .env ni desde `environment:` de compose.
readonly CODES_CONFIRMATION="apply-orion-code-normalization"
readonly MERGES_CONFIRMATION="apply-orion-stock-consolidation"

WEB_STOPPED=0
WRITES_STARTED=0

usage() {
  cat >&2 <<'USAGE'
Uso:
  DEPLOY_TARGET=<hostname> EXPECTED_SHA=<sha de 40> BACKUP_FILE=<backup.tar.gz> \
    ./scripts/run-orion-identity-repair.sh <superadmin user id>

  DEPLOY_TARGET=<hostname> EXPECTED_SHA=<sha de 40> BACKUP_FILE=<backup.tar.gz> \
  CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair \
    ./scripts/run-orion-identity-repair.sh <superadmin user id> --apply

Dry-run por defecto. BACKUP_FILE necesita su .sha256 hermano.
USAGE
  exit 2
}

die() {
  local code="$1"
  shift
  printf 'ERROR: %s\n' "$*" >&2
  exit "$code"
}

rollback_command() {
  printf "cd '%s' && bash scripts/restore-data.sh '%s'" "$APP_DIR" "$BACKUP_FILE"
}

print_rollback() {
  echo ""
  echo "Rollback de la base COMPLETA (reemplaza todo lo escrito después del backup):"
  echo "  $(rollback_command)"
}

restart_web() {
  # El wrapper no exporta APP_COMMIT como deploy.sh. No recrear evita reemplazar
  # el contenedor desplegado por otro identificado como commit "unknown".
  docker compose up -d --no-deps --no-recreate "$WEB_SERVICE"
  local deadline status
  deadline=$(($(date +%s) + HEALTH_TIMEOUT))
  until status="$(docker compose ps -q "$WEB_SERVICE" | xargs -r docker inspect -f '{{.State.Health.Status}}' 2>/dev/null)" \
    && [ "$status" = "healthy" ]; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "ERROR: '$WEB_SERVICE' no llegó a healthy (estado: ${status:-desconocido})." >&2
      # `compose up -d` ya pudo dejar la aplicación aceptando escrituras. La
      # ventana vuelve a cerrarse antes de recomendar diagnóstico o rollback.
      docker compose stop "$WEB_SERVICE" || true
      return 1
    fi
    sleep 3
  done
  WEB_STOPPED=0
  echo "    ✓ '$WEB_SERVICE' healthy."
}

on_exit() {
  local code=$?
  trap - EXIT
  if ((code != 0 && WEB_STOPPED)); then
    if ((WRITES_STARTED)); then
      echo "" >&2
      echo "URGENTE: la reparación se cortó DESPUÉS de empezar a escribir." >&2
      echo "         '$WEB_SERVICE' queda DETENIDA a propósito: no la reinicies sin diagnóstico." >&2
      print_rollback >&2
    else
      echo "==> No se escribió nada; reiniciando '$WEB_SERVICE'..." >&2
      restart_web >&2 || echo "URGENTE: no se pudo reiniciar '$WEB_SERVICE'; levantala a mano." >&2
    fi
  fi
  exit "$code"
}

# Foto de lo que la reparación NO puede cambiar. Va por stdin a psql: ninguna
# comilla del SQL pasa por el shell del contenedor.
snapshot() {
  docker compose exec -T "$DB_SERVICE" sh -lc \
    'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA' <<'SQL'
SELECT 'products=' || (SELECT count(*) FROM products)
    || '|batch_rows=' || (SELECT count(*) FROM product_batches)
    || '|batch_qty=' || (SELECT COALESCE(SUM(quantity), 0) FROM product_batches)
    || '|lot_on_hand=' || (SELECT COALESCE(SUM("onHand"), 0) FROM lots)
    || '|reservations=' || (SELECT count(*) FROM pending_inventory_reservations)
    || '|reserved_qty=' || (SELECT COALESCE(SUM(quantity), 0) FROM pending_inventory_reservations)
    || '|allocations=' || (SELECT count(*) FROM inventory_allocations)
    || '|allocated_qty=' || (SELECT COALESCE(SUM(quantity), 0) FROM inventory_allocations)
    || '|entries=' || (SELECT count(*) FROM inventory_entries)
    || '|pendings=' || (SELECT count(*) FROM pendings)
    || '|missing_items=' || (SELECT count(*) FROM missing_items);
SQL
}

# Corre una herramienta y traduce su salida: 0 sigue, 3 son bloqueos (sale 3),
# cualquier otra cosa es falla (sale 1).
run_tool() {
  local label="$1"
  shift
  local code=0
  echo ""
  echo "==> $label"
  docker compose run --rm --no-deps "$@" || code=$?
  case "$code" in
  0) ;;
  3)
    # En el apply de merges, 3 significa que uno o más grupos fallaron en SU
    # transacción: los grupos anteriores ya pueden estar confirmados. No es
    # "no se escribió nada"; on_exit deja web detenida e imprime el rollback.
    if [[ "$label" == "APPLY $MERGES_SERVICE" ]]; then
      die 3 "$label: uno o más grupos fallaron durante apply (listados arriba). Los grupos" \
        "anteriores pueden haber quedado escritos; '$WEB_SERVICE' queda detenida. Usá el rollback impreso."
    fi
    die 3 "$label: el preflight encontró bloqueos (listados arriba). No se escribió nada en este paso."
    ;;
  *) die 1 "$label terminó con código $code." ;;
  esac
}

# --------------------------------------------------------------------------
# Argumentos y guardas puras: nada de Docker hasta pasar todas.
# --------------------------------------------------------------------------
[[ $# -ge 1 && $# -le 2 ]] || usage
ACTOR="$1"
MODE="${2:-}"
[[ -n "$ACTOR" && "$ACTOR" != -* ]] || usage
[[ -z "$MODE" || "$MODE" == "--apply" ]] || usage

[[ -n "$DEPLOY_TARGET" ]] || die 2 "DEPLOY_TARGET es obligatorio (hostname exacto de este servidor)."
ACTUAL_HOST="$(hostname 2>/dev/null || true)"
if [[ -z "$ACTUAL_HOST" || "$ACTUAL_HOST" != "$DEPLOY_TARGET" ]]; then
  die 1 "este servidor es '${ACTUAL_HOST:-desconocido}' y DEPLOY_TARGET='$DEPLOY_TARGET'. No se tocó nada."
fi

for prod in $PRODUCTION_HOSTS; do
  if [[ "$ACTUAL_HOST" == "$prod" && "$ORION_REPAIR_PRODUCTION_APPROVED" != "$PRODUCTION_APPROVAL" ]]; then
    die 2 "'$ACTUAL_HOST' es PRODUCCIÓN. Solo con la validación en el VPS de pruebas aprobada:" \
      "ORION_REPAIR_PRODUCTION_APPROVED=$PRODUCTION_APPROVAL. No se tocó nada."
  fi
done

[[ "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]] || die 2 "EXPECTED_SHA debe ser el SHA completo de 40 hex (git rev-parse HEAD)."
HEAD_SHA="$(git -C "$APP_DIR" rev-parse HEAD)" || die 1 "no se pudo leer el commit de $APP_DIR."
[[ "$HEAD_SHA" == "$EXPECTED_SHA" ]] || die 1 "HEAD es $HEAD_SHA y se esperaba $EXPECTED_SHA. No se tocó nada."
LOCAL_CHANGES="$(git -C "$APP_DIR" status --porcelain --untracked-files=normal)" || die 1 "no se pudo leer git status."
[[ -z "$LOCAL_CHANGES" ]] || die 1 "hay cambios locales que entrarían en la imagen: $LOCAL_CHANGES"

[[ -f "$APP_DIR/.env" ]] || die 1 "falta $APP_DIR/.env."

[[ -n "$BACKUP_FILE" ]] || die 2 "BACKUP_FILE es obligatorio: el .tar.gz de scripts/backup-data.sh, con su .sha256."
[[ -f "$BACKUP_FILE" ]] || die 1 "no existe el backup '$BACKUP_FILE'."
BACKUP_FILE="$(cd "$(dirname "$BACKUP_FILE")" && pwd)/$(basename "$BACKUP_FILE")"
[[ -f "$BACKUP_FILE.sha256" ]] || die 1 "falta '$BACKUP_FILE.sha256'. Sin checksum no hay backup verificado."
# Desde el directorio del backup, con el nombre pelado: así se generó (runbook,
# paso 2) y así lo exige restore-data.sh.
if ! (cd "$(dirname "$BACKUP_FILE")" && sha256sum --check --status "$(basename "$BACKUP_FILE").sha256"); then
  die 1 "el checksum de '$BACKUP_FILE' NO coincide. No se tocó nada."
fi

if [[ "$MODE" == "--apply" ]]; then
  [[ "$CONFIRM_ORION_IDENTITY_REPAIR" == "$FLOW_CONFIRMATION" ]] ||
    die 2 "--apply exige CONFIRM_ORION_IDENTITY_REPAIR=$FLOW_CONFIRMATION. No se tocó nada."
  echo "==> APPLY confirmado en '$ACTUAL_HOST' sobre $HEAD_SHA."
else
  echo "==> DRY-RUN: no se escribirán datos."
fi
echo "    ✓ Host $ACTUAL_HOST · commit $HEAD_SHA · backup verificado $BACKUP_FILE"

# --------------------------------------------------------------------------
# Efectos.
# --------------------------------------------------------------------------
cd "$APP_DIR"
trap on_exit EXIT

echo "==> Construyendo $CODES_SERVICE y $MERGES_SERVICE del commit verificado..."
docker compose build "$CODES_SERVICE" "$MERGES_SERVICE"

echo "==> Deteniendo '$WEB_SERVICE' (nadie escribe durante la reparación)..."
WEB_STOPPED=1
docker compose stop "$WEB_SERVICE"

BEFORE="$(snapshot)" || die 1 "no se pudo tomar la foto previa de la base."
echo "    foto previa: $BEFORE"

run_tool "Dry-run $CODES_SERVICE" "$CODES_SERVICE" "--actor=$ACTOR"
run_tool "Dry-run $MERGES_SERVICE" "$MERGES_SERVICE" "--actor=$ACTOR" --consolidate-stock

if [[ "$MODE" == "--apply" ]]; then
  WRITES_STARTED=1
  run_tool "APPLY $CODES_SERVICE" -e "ORION_REPAIR_CONFIRM=$CODES_CONFIRMATION" \
    "$CODES_SERVICE" "--actor=$ACTOR" --apply
  run_tool "APPLY $MERGES_SERVICE" -e "ORION_REPAIR_CONFIRM=$MERGES_CONFIRMATION" \
    "$MERGES_SERVICE" "--actor=$ACTOR" --consolidate-stock --apply
fi

AFTER="$(snapshot)" || die 1 "no se pudo tomar la foto posterior de la base."
echo ""
echo "==> Postchecks"
echo "    antes:   $BEFORE"
echo "    después: $AFTER"
[[ -n "$BEFORE" && "$BEFORE" == "$AFTER" ]] ||
  die 1 "conteos o stock CAMBIARON. La reparación reasigna lotes entre productos pero no cambia filas ni unidades totales."
echo "    ✓ Filas/unidades de lotes, reservas, asignaciones, entradas, pendientes y faltantes sin cambios."

echo ""
echo "==> Reiniciando '$WEB_SERVICE'..."
restart_web || die 1 "'$WEB_SERVICE' no volvió healthy."

if [[ "$MODE" == "--apply" ]]; then
  echo ""
  echo "APPLY completado. Validá en la aplicación antes de cerrar la ventana."
  print_rollback
else
  echo ""
  echo "DRY-RUN completado: no se escribió nada. Revisá los dos planes de arriba."
fi
