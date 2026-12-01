#!/usr/bin/env bash
set -Eeuo pipefail

# ==========================================================================
# Droguería Específica — deploy en VPS
#
# Flujo: backup -> pull -> build -> db up -> migrate -> seed -> web up -> verify
#
# IMPORTANTE: el contenedor `web` es Next.js standalone y NO incluye Prisma/seed.
# Por eso las migraciones y el seed se ejecutan explícitamente desde los targets
# dedicados del Dockerfile (`migrate` y `seed`), igual que el VPS de Reservas en
# cuanto a flujo operativo, pero respetando la arquitectura Docker de este repo.
#
# Acceso final:  http://<ip-vps>:3132   (externo 3132 -> interno 3000)
# ==========================================================================

# APP_DIR se autodetecta desde la ubicación del script (robusto ante cualquier
# ruta de clonado). Se puede sobreescribir con la variable de entorno APP_DIR.
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
BACKUP_DIR="$APP_DIR/backups"
BRANCH="${BRANCH:-main}"
# Opcional: SHA completo (40 hex) que se espera desplegar. Con él, el deploy es
# estricto: se detiene si quedan cambios locales que alterarían lo construido,
# si lo traído del remoto no es ese commit (antes de mover el checkout) o si
# después del pull HEAD no es exactamente ese commit. Sin él, los cambios
# locales solo se avisan.
#
# En los dos casos el deploy exige estar parado en "$BRANCH" (ver la guarda de
# rama más abajo): un deploy desde otra rama o con HEAD desacoplado, que antes
# seguía, ahora se detiene con un mensaje.
EXPECTED_SHA="${EXPECTED_SHA:-}"
EXPECTED_SHA="${EXPECTED_SHA,,}"   # se acepta en mayúsculas, como lo muestran algunas UIs
# Host contra el que se autoriza este despliegue, verificado contra el hostname
# real antes de tocar nada. Mismo criterio que EXPECTED_SHA: el operador declara
# lo que espera y el script comprueba. Vacío = sin verificar, que es el
# comportamiento histórico.
#
# El 30 de octubre de 2026 un despliegue destinado al VPS de pruebas entró en
# producción: había dos sesiones SSH abiertas y el comando cayó en la
# equivocada. El script verificaba QUÉ desplegaba —rama, commit, árbol limpio—
# y nada sobre DÓNDE. Lo único que separaba los dos servidores era la memoria
# del operador sobre qué terminal estaba mirando.
DEPLOY_TARGET="${DEPLOY_TARGET:-}"
# Con 1, el script se posiciona en "$BRANCH" por su cuenta en lugar de abortar.
# Es autorización explícita: por defecto nada mueve el checkout, y la rama la
# sigue nombrando el operador mediante BRANCH.
SWITCH_BRANCH="${SWITCH_BRANCH:-0}"
WEB_SERVICE="${WEB_SERVICE:-web}"
DB_SERVICE="${DB_SERVICE:-postgres}"
MIGRATE_SERVICE="${MIGRATE_SERVICE:-migrate}"
SEED_SERVICE="${SEED_SERVICE:-seed}"
REPAIR_SERVICE="${REPAIR_SERVICE:-repair}"
# Reparación de identidad Orión (scripts/run-orion-identity-repair.sh). Se
# construyen en cada deploy para que la ventana de mantenimiento use la imagen
# del commit desplegado y no una vieja que siga con las guardas anteriores.
REPAIR_CODES_SERVICE="${REPAIR_CODES_SERVICE:-repair-codes}"
REPAIR_MERGES_SERVICE="${REPAIR_MERGES_SERVICE:-repair-merges}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"   # segundos a esperar a que `web` quede healthy

# --------------------------------------------------------------------------
# Guardas puras: deciden y no actúan. El efecto (fetch, switch, build) vive en
# el flujo principal, así que estas funciones se pueden probar sin Docker, sin
# git y sin red —ver scripts/deploy.test.sh.
# --------------------------------------------------------------------------

# Compara el destino declarado con el hostname real. Coincidencia EXACTA: una
# guarda que aceptara prefijos haría que "vps" validara los dos servidores, y
# una guarda ambigua no es una guarda.
assert_deploy_target() {
  local declared="$1" actual="$2"
  [ -n "$declared" ] || return 0
  if [ -z "$actual" ]; then
    echo "ERROR: DEPLOY_TARGET='$declared' pero no se pudo resolver el hostname de esta máquina."
    echo "       No se verifica a ciegas: desplegar sin saber dónde es el riesgo que esta guarda evita."
    return 1
  fi
  [ "$declared" = "$actual" ] && return 0
  echo "ERROR: este servidor es '$actual' y DEPLOY_TARGET='$declared'."
  echo "       No se tocó nada. Si de verdad querés desplegar acá:  DEPLOY_TARGET=$actual ./deploy.sh"
  return 1
}

# Qué hacer con la rama actual: ok (ya estamos), switch (autorizado) o abort.
# Solo el 1 exacto autoriza; un valor accidental no puede mover el checkout.
branch_action() {
  local current="$1" wanted="$2" allow_switch="$3"
  if [ "$current" = "$wanted" ]; then
    printf 'ok'
  elif [ "$allow_switch" = 1 ]; then
    printf 'switch'
  else
    printf 'abort'
  fi
}

cd "$APP_DIR"

# --------------------------------------------------------------------------
# Qué se va a construir: rama, cambios locales y commit esperado.
#
# `git pull` integra SIEMPRE en la rama actual. Si no es "$BRANCH", se
# adelantaría otra rama local: con BRANCH de pruebas estando en `main`, `main`
# quedaría apuntando a la rama de pruebas y el próximo deploy normal abortaría
# por divergencia. Por eso se exige estar parado en "$BRANCH".
#
# La imagen se construye con `COPY . .`: un archivo modificado o sin rastrear
# (no ignorado) entra en lo construido aunque no esté en el commit. Estas
# guardas solo LEEN el estado; nunca borran ni sobrescriben nada.
# --------------------------------------------------------------------------
echo "==> Verificando rama y cambios locales..."
if [ -n "$EXPECTED_SHA" ] && ! [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "ERROR: EXPECTED_SHA debe ser el SHA completo de 40 caracteres hexadecimales (git rev-parse HEAD)."
  exit 1
fi

# `hostname -s` para el nombre corto, que es como se nombran estos VPS. Si no
# se puede resolver queda vacío y la guarda decide: sin destino declarado no
# pasa nada, con destino declarado aborta.
ACTUAL_HOST="$(hostname -s 2>/dev/null || hostname 2>/dev/null || true)"
assert_deploy_target "$DEPLOY_TARGET" "$ACTUAL_HOST" || exit 1
[ -n "$DEPLOY_TARGET" ] && echo "    ✓ Servidor verificado: $ACTUAL_HOST"

CURRENT_BRANCH="$(git branch --show-current)"
case "$(branch_action "$CURRENT_BRANCH" "$BRANCH" "$SWITCH_BRANCH")" in
ok) ;;
switch)
  echo "    La rama actual es '${CURRENT_BRANCH:-HEAD desacoplado}'; SWITCH_BRANCH=1 autoriza pasar a '$BRANCH'."
  git fetch origin "$BRANCH"
  git switch "$BRANCH" 2>/dev/null || git switch --track "origin/$BRANCH"
  CURRENT_BRANCH="$(git branch --show-current)"
  # El switch puede no dejarnos donde pedimos (rama protegida por cambios
  # locales, por ejemplo). Se vuelve a comprobar antes de construir.
  [ "$CURRENT_BRANCH" = "$BRANCH" ] || {
    echo "ERROR: tras el switch la rama es '${CURRENT_BRANCH:-HEAD desacoplado}' y se esperaba '$BRANCH'."
    exit 1
  }
  ;;
*)
  echo "ERROR: la rama actual es '${CURRENT_BRANCH:-HEAD desacoplado}' y BRANCH='$BRANCH'."
  echo "       Cambiá primero de rama:  git fetch origin && git switch --track origin/$BRANCH"
  echo "       (o, si ya existe localmente:  git switch $BRANCH)"
  echo "       O autorizá que lo haga el script:  SWITCH_BRANCH=1 BRANCH=$BRANCH ./deploy.sh"
  exit 1
  ;;
esac

LOCAL_CHANGES="$(git status --porcelain --untracked-files=normal)"
if [ -n "$LOCAL_CHANGES" ]; then
  if [ -n "$EXPECTED_SHA" ]; then
    echo "ERROR: hay cambios locales que alterarían lo construido respecto de $EXPECTED_SHA:"
    echo "$LOCAL_CHANGES" | sed 's/^/       /'
    echo "       No se tocó nada. Revisalos (commit, stash o moverlos fuera del repo) y volvé a correr."
    exit 1
  fi
  echo "    ⚠ Hay cambios locales (entran en la imagen con COPY . .):"
  echo "$LOCAL_CHANGES" | sed 's/^/      /'
fi

echo "==> Creating backup..."
mkdir -p "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/drogueria-before-deploy-$(date +%Y%m%d-%H%M%S).tar.gz"
tar --exclude='./backups' \
    --exclude='./node_modules' \
    --exclude='./apps/web/node_modules' \
    --exclude='./.next' \
    --exclude='./apps/web/.next' \
    --exclude='./.git' \
    -czf "$BACKUP_FILE" .
echo "Backup created: $BACKUP_FILE"

echo "==> Updating code..."
git fetch origin "$BRANCH"

# Lo que trajo el fetch se compara ANTES del pull: si no es el commit esperado,
# el deploy se detiene sin mover la rama ni el árbol de trabajo.
if [ -n "$EXPECTED_SHA" ]; then
  FETCHED_SHA="$(git rev-parse FETCH_HEAD)"
  if [ "$FETCHED_SHA" != "$EXPECTED_SHA" ]; then
    echo "ERROR: origin/$BRANCH está en $FETCHED_SHA y se esperaba $EXPECTED_SHA."
    echo "       El deploy se detiene sin mover el checkout, sin construir y sin tocar la base."
    exit 1
  fi
fi

git pull --ff-only origin "$BRANCH"

# Segunda comprobación, ya sobre el árbol que se va a construir: cubre el caso
# en que el pull no avanzó (p. ej. la rama local estaba por delante).
if [ -n "$EXPECTED_SHA" ]; then
  DEPLOY_SHA="$(git rev-parse HEAD)"
  if [ "$DEPLOY_SHA" != "$EXPECTED_SHA" ]; then
    echo "ERROR: se esperaba desplegar $EXPECTED_SHA y HEAD quedó en $DEPLOY_SHA."
    echo "       El deploy se detiene ANTES de construir y de tocar la base."
    exit 1
  fi
  echo "    ✓ Commit verificado: $DEPLOY_SHA"
fi

echo "==> Verificando que exista .env..."
if [ ! -f "$APP_DIR/.env" ]; then
  echo "ERROR: falta $APP_DIR/.env (copialo de env.example y completá los valores)."
  exit 1
fi

# Commit que se va a desplegar. Viaja al contenedor como `APP_COMMIT` y aparece
# en cada evento de diagnóstico, para saber con qué versión corrió un intento.
APP_COMMIT="$(git rev-parse --short HEAD)"
export APP_COMMIT
echo "==> Deploying commit $APP_COMMIT"

echo "==> Building web image..."
# Build the deploy images explicitly. `web` is the runtime image; the others
# are one-shot operational images. Building `repair` here proves that the exact
# artifact needed in a maintenance window exists before the deploy is declared
# healthy.
docker compose build \
  "$WEB_SERVICE" \
  "$MIGRATE_SERVICE" \
  "$SEED_SERVICE" \
  "$REPAIR_SERVICE" \
  "$REPAIR_CODES_SERVICE" \
  "$REPAIR_MERGES_SERVICE"

echo "==> Starting database..."
docker compose up -d "$DB_SERVICE"

# --------------------------------------------------------------------------
# Punto de restauración de la BASE DE DATOS.
#
# El tar de arriba respalda el código, NO los datos: Postgres vive en el volumen
# `postgres_data`, fuera de APP_DIR. Sin este dump, una migración que salga mal
# deja el negocio sin forma de volver atrás — y las migraciones de enum de
# PostgreSQL no se revierten (no existe DROP VALUE), así que el único rollback
# real es restaurar este archivo.
#
# Aborta el deploy si el dump falla: desplegar sin punto de retorno es
# exactamente el riesgo que este paso existe para evitar.
# --------------------------------------------------------------------------
echo "==> Waiting for database before dumping..."
db_deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
until docker compose exec -T "$DB_SERVICE" sh -lc 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$db_deadline" ]; then
    echo "ERROR: la base no aceptó conexiones a tiempo; no se puede respaldar."
    docker compose logs --tail=80 "$DB_SERVICE"
    exit 1
  fi
  sleep 2
done

DB_DUMP_FILE="$BACKUP_DIR/drogueria-db-before-deploy-$(date +%Y%m%d-%H%M%S).sql.gz"
echo "==> Dumping database to $DB_DUMP_FILE ..."
if ! docker compose exec -T "$DB_SERVICE" sh -lc \
       'pg_dump --clean --if-exists -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     | gzip > "$DB_DUMP_FILE"; then
  echo "ERROR: falló el respaldo de la base. El deploy se detiene ANTES de migrar."
  rm -f "$DB_DUMP_FILE"
  exit 1
fi

# Un dump vacío o truncado es peor que no tener dump: da una falsa sensación de
# respaldo. Se verifica que el archivo sea un gzip legible y no esté vacío.
if ! gzip -t "$DB_DUMP_FILE" 2>/dev/null || [ ! -s "$DB_DUMP_FILE" ]; then
  echo "ERROR: el respaldo quedó vacío o corrupto ($DB_DUMP_FILE). El deploy se detiene."
  exit 1
fi
echo "    ✓ Respaldo verificado: $DB_DUMP_FILE ($(du -h "$DB_DUMP_FILE" | cut -f1))"
echo "    Para restaurar:  gunzip -c '$DB_DUMP_FILE' | docker compose exec -T $DB_SERVICE sh -lc 'psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\"'"

echo "==> Waiting for database..."
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
until db_status="$(docker compose ps -q "$DB_SERVICE" | xargs -r docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null)"; [ "$db_status" = "healthy" ] || [ "$db_status" = "running" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "ERROR: '$DB_SERVICE' no llegó a 'healthy/running' (estado: ${db_status:-desconocido}). Últimos logs:"
    docker compose logs --tail=80 "$DB_SERVICE"
    exit 1
  fi
  sleep 2
done
docker compose ps

# --------------------------------------------------------------------------
# Preflight de identidad canónica de laboratorios.
#
# `20260828120000_add_laboratory_canonical_identity` ABORTA a propósito si la
# base ya trae dos laboratorios que colapsan a la misma identidad ("Bayer" y
# "bayer"). Sin este paso uno se entera en el medio de la migración; con él, se
# entera acá, con el respaldo ya hecho y sin nada tocado todavía.
#
# Es de SOLO LECTURA: instala la regla de la migración como función temporal de
# su sesión y hace un SELECT agrupado. No escribe, no elige y no reasigna nada
# — eso es una decisión de negocio y la toma una persona.
#
# Corre en la imagen `migrate` (ya construida arriba) con `--no-deps`, así no
# arrastra el resto del compose. Código 1 = hay duplicados; 2 = no se pudo
# verificar. Los dos abortan: desplegar sin saber es el riesgo que esto evita.
# --------------------------------------------------------------------------
echo "==> Preflight: identidad canónica de laboratorios..."
if ! docker compose run --rm --no-deps "$MIGRATE_SERVICE" \
       node_modules/.bin/tsx prisma/preflight-laboratory-identity.ts; then
  echo ""
  echo "ERROR: el preflight de laboratorios no pasó. El deploy se detiene ANTES de migrar."
  echo "       La base quedó intacta y el respaldo de arriba sigue siendo válido."
  echo "       Resolvé los duplicados que se listan arriba y volvé a correr ./deploy.sh"
  exit 1
fi

echo "==> Running Prisma migrations..."
docker compose run --rm --no-deps "$MIGRATE_SERVICE"

echo "==> Running seed without pnpm reinstall..."
docker compose run --rm --no-deps "$SEED_SERVICE"

echo "==> Starting containers..."
# Dependencies already ran explicitly above. `--no-deps` prevents compose from
# re-running migrate/seed through depends_on when recreating the web container.
docker compose up -d --no-deps "$WEB_SERVICE"

echo "==> Waiting for containers..."
docker compose ps

echo "==> Waiting for '$WEB_SERVICE' health (timeout ${HEALTH_TIMEOUT}s)..."
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
until status="$(docker compose ps -q "$WEB_SERVICE" | xargs -r docker inspect -f '{{.State.Health.Status}}' 2>/dev/null)"; [ "$status" = "healthy" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "ERROR: '$WEB_SERVICE' no llegó a 'healthy' (estado: ${status:-desconocido}). Últimos logs:"
    docker compose logs --tail=80 "$WEB_SERVICE"
    exit 1
  fi
  sleep 3
done
echo "    '$WEB_SERVICE' is healthy."

echo "==> Verifying seeded users..."
# La tabla real es "users" (el modelo Prisma User está mapeado con @@map).
# Verificación informativa: nunca debe abortar el deploy si ya está healthy.
docker compose exec -T "$DB_SERVICE" sh -lc \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select email, role from \"users\" order by role;"' \
  || echo "    (verificación de usuarios omitida — el servicio web ya está healthy)"

# --------------------------------------------------------------------------
# Chequeos post-deploy (informativos: nunca abortan un deploy ya healthy, pero
# avisan fuerte si algo quedó mal). Cubren lo que un healthcheck genérico no ve:
#   1) que las migraciones del ciclo operativo quedaron aplicadas en la base;
#   2) que /reportes renderiza sin 5xx (el SSR de recharts es el riesgo real).
#
# Se consulta `information_schema` en vez de parsear la salida de `\d`: los
# nombres de columna de Prisma son camelCase y el formato de los meta-comandos
# de psql no es un contrato estable.
# --------------------------------------------------------------------------

# Ejecuta una query y devuelve el resultado sin formato (-tA). Falla con estado
# distinto de cero si no se puede consultar la base.
db_query() {
  docker compose exec -T "$DB_SERVICE" sh -lc \
    "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -tAc \"$1\"" 2>/dev/null
}

schema_ok=1

check_table() {
  local table="$1"
  local exists
  if ! exists="$(db_query "select to_regclass('public.$table') is not null;")"; then
    echo "    ⚠ No se pudo verificar la tabla '$table'."
    schema_ok=0
    return
  fi
  if [ "$exists" = "t" ]; then
    echo "    ✓ Tabla '$table' presente."
  else
    echo "    ⚠ Falta la tabla '$table' — revisá el paso de migración de arriba."
    schema_ok=0
  fi
}

# $2 es una lista de literales SQL: 'colA','colB'. Reporta las que falten.
check_columns() {
  local table="$1"
  local expected="$2"
  local missing
  if ! missing="$(db_query "select coalesce(string_agg(c, ', '), '') from unnest(array[$expected]) as c where c not in (select column_name from information_schema.columns where table_schema = 'public' and table_name = '$table');")"; then
    echo "    ⚠ No se pudieron verificar las columnas de '$table'."
    schema_ok=0
    return
  fi
  if [ -z "$missing" ]; then
    echo "    ✓ '$table' tiene todas las columnas esperadas."
  else
    echo "    ⚠ '$table' no tiene: $missing — revisá el paso de migración de arriba."
    schema_ok=0
  fi
}

echo "==> Post-deploy: verificando el esquema del ciclo operativo..."
if ! db_query "select 1;" >/dev/null; then
  echo "    (verificación de esquema omitida — no se pudo consultar la base; '$WEB_SERVICE' ya está healthy)"
else
  check_table "pending_deliveries"
  check_table "suppliers"
  check_table "laboratories"
  check_columns "pendings" "'deliveredQuantity','completedAt','cancelledAt','cancelledById','cancelReason'"
  check_columns "missing_items" "'confirmedAt','confirmedById','confirmationNote','orderedAt','orderedById','supplierId','sellerCode'"
  check_columns "products" "'needsReview'"
  # Ciclo de cumplimiento (compra -> bodega -> facturación -> entrega). Si estas
  # faltan, la app arranca igual pero el vendedor nunca ve "disponible para
  # facturar" y las entregas parciales no cierran.
  check_table "inventory_allocations"
  check_table "pending_inventory_reservations"
  check_columns "pendings" "'purchaseStatus','availabilityStatus','customerStatus','inventoryReadyQuantity','reservedInventoryQuantity','invoicedQuantity','contactedAt','contactedById','invoicedAt','invoicedById'"
  check_columns "missing_items" "'receivedQuantity','arrivedAt','arrivedById'"
  check_columns "inventory_entries" "'idempotencyKey','requestFingerprint'"

  if [ "$schema_ok" -eq 1 ]; then
    echo "    ✓ Esquema del ciclo operativo aplicado por completo."
  else
    echo "    ⚠ El esquema quedó incompleto. El deploy sigue porque '$WEB_SERVICE' está healthy,"
    echo "      pero las funciones de entrega/pedido pueden fallar en runtime."
  fi
fi

echo "==> Post-deploy: verificando que /reportes responda sin 5xx..."
# /reportes está tras auth: sin sesión redirige a /login (2xx/3xx = OK). Solo un
# 5xx o un fallo de fetch indican que la página crasheó al renderizar. Usamos el
# fetch de Node dentro del contenedor (mismo mecanismo que el healthcheck).
if reportes_status="$(docker compose exec -T "$WEB_SERVICE" node -e \
     "fetch('http://127.0.0.1:3000/reportes',{redirect:'manual'}).then(r=>{console.log(r.status);process.exit(r.status>=500?1:0)}).catch(()=>{console.log('sin-respuesta');process.exit(1)})" \
     2>/dev/null)"; then
  echo "    ✓ /reportes responde (HTTP $reportes_status)."
else
  echo "    ⚠ /reportes devolvió un problema (HTTP ${reportes_status:-sin-respuesta}). Últimos logs de '$WEB_SERVICE':"
  docker compose logs --tail=40 "$WEB_SERVICE"
fi

# --------------------------------------------------------------------------
# Readiness: ¿la web LLEGA a la base?
#
# El healthcheck de Docker mira `/api/health`, que no toca la base a propósito.
# Eso deja un hueco: un despliegue con la `DATABASE_URL` mal escrita queda
# `healthy` y se ve perfecto hasta que alguien intenta cargar un pendiente.
#
# INFORMATIVO, como los dos chequeos de arriba: nunca aborta un despliegue que
# ya está healthy. Solo lo dice fuerte, que es lo que faltaba.
# --------------------------------------------------------------------------
echo "==> Post-deploy: verificando que la web alcance la base..."
if ready_status="$(docker compose exec -T "$WEB_SERVICE" node -e \
     "fetch('http://127.0.0.1:3000/api/ready').then(r=>{console.log(r.status);process.exit(r.ok?0:1)}).catch(()=>{console.log('sin-respuesta');process.exit(1)})" \
     2>/dev/null)"; then
  echo "    ✓ La web consulta PostgreSQL correctamente (HTTP $ready_status)."
else
  echo "    ⚠ La web NO alcanza la base (HTTP ${ready_status:-sin-respuesta})."
  echo "      El contenedor está healthy igual: /api/health no consulta la base."
  echo "      Revisá DATABASE_URL en el .env y los logs de '$WEB_SERVICE'."
  docker compose logs --tail=40 "$WEB_SERVICE"
fi

echo "==> Final container status:"
docker compose ps

echo "Deploy completed successfully."
