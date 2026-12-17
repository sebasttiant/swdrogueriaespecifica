# Runbook: liberar reservas fantasma (S9)

Antes de la confirmación explícita de bodega, el alta de un pendiente reservaba
stock histórico de `product_batches` a los milisegundos de nacer. El pendiente
quedaba en amarillo, "Listo para facturar", sin que bodega hubiera entregado
nada. El código nuevo ya no lo hace (S1/S2), pero los pendientes que quedaron
así siguen reservados. Diagnóstico sobre la copia restaurada de producción del
2026-12-16: 9 pendientes activos.

La herramienta `release-phantom-claims` suelta esas reservas **solo para los ids
que elegís vos, después de verificar físicamente en bodega**. Este runbook no
ejecuta nada por sí mismo: cada paso lo corre una persona.

## Qué hace, por cada id (una transacción por pendiente)

- Bloquea el pendiente (`FOR UPDATE`) y después sus reservas. Antes toma el
  producto en `KEY SHARE`, porque el orden global de locks es productos →
  pendientes.
- Borra las reservas del pendiente en `pending_inventory_reservations`.
- **No toca la cantidad de ningún lote.** Una reserva nunca descontó el lote,
  así que soltarla tampoco lo incrementa. Las unidades quedan libres para la
  venta.
- Pone `inventoryReadyQuantity = 0`, `reservedInventoryQuantity = 0` y
  `availabilityStatus = ESPERANDO`. No cambia `status`, `customerStatus` ni
  `purchaseStatus`.
- Deja **un** faltante abierto por lo adeudado al cliente, para que el pendiente
  vuelva a aparecer en Abastecimiento:
  - si no hay faltante abierto, lo crea con el mismo `createMissingItem` que usa
    el alta (FALTANTE, a nombre del dueño del pendiente);
  - si hay uno abierto (FALTANTE o PEDIDO), lo amplía hasta el total adeudado
    y conserva su estado. Uno `EN_BODEGA` no se toca: rechaza el id (ver
    `ARRIVED_AT_WAREHOUSE`).
- Escribe una auditoría `pending.update` con canal `release-phantom-claims`. El
  `before` y el `after` guardan los contadores, las reservas borradas (lote y
  cantidad) y el faltante.
- **No encola ningún aviso** (`pending.availability.*` ni ningún otro).

## Cuándo se niega (no escribe nada para ese id)

| Código | Motivo |
| --- | --- |
| `NOT_FOUND` | El id no existe. |
| `TERMINAL` | El pendiente está `ENTREGADO`, `CANCELADO` o `CLOSED_PARTIAL`. |
| `DELIVERED` | Tiene entregas registradas. |
| `INVOICED` | Ya se facturó contra la reserva. |
| `ARRIVED_AT_WAREHOUSE` | Bodega marcó la llegada física: el pendiente está en `LLEGO_BODEGA`, o tiene un faltante abierto en `EN_BODEGA` (una llegada parcial puede no haber cambiado la disponibilidad). Corresponde cargar la entrada, no liberar. |
| `ENTRY_BACKED_RESERVATION` | Una reserva usa un lote con una entrada creada **en o después** del alta del pendiente. Eso es una llegada real. |
| `UNLINKED_LATER_ENTRY` | Hay entradas del mismo producto, posteriores al alta, sin lote vinculado. No se puede descartar que respalden la reserva. |
| `ENTRY_ALLOCATION` | Una entrada ya le asignó unidades al pendiente o a su faltante. |
| `AMBIGUOUS_RAIL` | Tiene más de un faltante abierto, o uno de otro producto. Se revisa a mano. |
| `NOTHING_OUTSTANDING` | No queda cantidad adeudada. |
| `CONCURRENT_CHANGE` | El pendiente cambió entre la revisión y la escritura. Esa transacción se revirtió. |

Un lote con una entrada **anterior** al alta no bloquea. Ese stock es
histórico, y la reserva sigue siendo fantasma.

Con `--apply`, primero se revisa la lista entera. **Si un solo id se rechaza,
no se escribe ninguno.** Quitalo de la lista, o resolvelo, y repetí el dry-run.

Volver a correr sobre un pendiente ya liberado devuelve `noop` y no escribe
nada.

## Guardas

| Guarda | Qué exige |
| --- | --- |
| Modo | Dry-run por defecto. Solo escribe con `--apply`. |
| Confirmación | `--apply` exige `CONFIRM_REPAIR_APPLY=apply-phantom-claim-release`, pasada por invocación con `docker compose run -e`. Nunca va en `.env` ni en `docker-compose.yml`. |
| Host | `DEPLOY_TARGET` es obligatorio, incluso en dry-run, y tiene que ser igual a `HOST_HOSTNAME`. `HOST_HOSTNAME` se pasa como `-e HOST_HOSTNAME="$(hostname)"`, y el shell del host lo resuelve antes de entrar al contenedor. Es la misma comparación que hacen los wrappers de las demás reparaciones. |
| Actor | `--actor=<user id>` tiene que ser un usuario `ADMIN` o `SUPERADMIN` activo y no archivado. Se valida también en dry-run. |
| Lista | `--pendings=<id>,<id>,...` es explícita, sin repetidos, con un máximo de 50 ids. Nunca se infiere de la base. |

Códigos de salida:

| Código | Significado |
| --- | --- |
| 0 | Dry-run o apply sin rechazos (incluye `noop`). |
| 1 | Falla inesperada, o el host no coincide con `DEPLOY_TARGET`. |
| 2 | Uso inválido o guarda rechazada (actor, ids, `DEPLOY_TARGET`, confirmación). |
| 3 | Algún id se rechazó. Si fue en la revisión previa de `--apply`, no se escribió ninguno. |

Con `| tee`, el código que muestra el shell es el de `tee`. Usá
`echo "${PIPESTATUS[0]}"` justo después.

## Hosts

- VPS de pruebas: `vpsovhcloudsoprotelco`
- Producción: `vpsovhcloudilasesorias`
- Directorio: `/opt/docker/swdrogueriaespecifica`

Todos los comandos se corren desde ese directorio:

```bash
cd /opt/docker/swdrogueriaespecifica
```

## Paso 1 — Desplegar el commit que trae la herramienta

Deploy normal con `deploy.sh` y `EXPECTED_SHA`, primero en pruebas y después
en producción. `deploy.sh` no construye esta imagen, así que construila
explícitamente desde el mismo checkout:

```bash
git rev-parse HEAD     # tiene que ser el commit desplegado
docker compose build release-phantom-claims
```

La imagen se construye con `COPY . .`: no la construyas con cambios locales en
el árbol.

## Paso 2 — Diagnóstico de solo lectura (servicio `postgres`)

Lista los pendientes activos que tienen reservas y ninguna entrada en o después
de su alta sobre esos lotes. La columna `reservada_al_alta` marca el patrón del
incidente: todas sus reservas se crearon dentro del primer segundo de vida del
pendiente. La transacción es `READ ONLY` y cualquier escritura falla.

```bash
docker compose exec -T postgres sh -lc 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  <<'SQL' | tee /var/tmp/reservas-fantasma-diagnostico.txt
BEGIN TRANSACTION READ ONLY;
\pset pager off
-- >>> diagnostico-reservas-fantasma
WITH r AS (
  SELECT pir."pendingId",
         pir.quantity AS reserved,
         pir."createdAt" AS reserved_at,
         pb."batchCode",
         pb.quantity AS batch_quantity,
         EXTRACT(EPOCH FROM (pir."createdAt" - p."createdAt")) * 1000 AS ms_after_registration,
         EXISTS (SELECT 1 FROM inventory_entries ie
                  WHERE ie."productBatchId" = pir."batchId"
                    AND ie."createdAt" >= p."createdAt") AS later_entry,
         EXISTS (SELECT 1 FROM inventory_entries ie
                  WHERE ie."productBatchId" = pir."batchId") AS any_entry
    FROM pending_inventory_reservations pir
    JOIN pendings p ON p.id = pir."pendingId"
    JOIN product_batches pb ON pb.id = pir."batchId"
   WHERE p.status::text NOT IN ('ENTREGADO', 'CANCELADO', 'CLOSED_PARTIAL')
)
SELECT p.id AS pending_id,
       pr.name AS producto,
       pr."orionCode" AS orion,
       p.quantity AS cantidad,
       p.status::text AS estado,
       p."availabilityStatus"::text AS disponibilidad,
       p."customerStatus"::text AS cliente,
       p."inventoryReadyQuantity" AS listo,
       p."reservedInventoryQuantity" AS reservado,
       p."invoicedQuantity" AS facturado,
       p."deliveredQuantity" AS entregado,
       p."createdAt" AS alta,
       bool_and(r.ms_after_registration < 1000) AS reservada_al_alta,
       string_agg(format('%s: %s u de %s (+%s ms)%s', r."batchCode", r.reserved, r.batch_quantity,
                         round(r.ms_after_registration),
                         CASE WHEN r.any_entry THEN ' [entrada anterior]' ELSE '' END),
                  '; ' ORDER BY r.reserved_at) AS reservas,
       (SELECT count(*) FROM inventory_allocations ia
          LEFT JOIN missing_items mi ON mi.id = ia."missingItemId"
         WHERE ia."pendingId" = p.id OR mi."originId" = p.id) AS asignaciones,
       (SELECT count(*) FROM missing_items mi
         WHERE mi."originId" = p.id
           AND mi.status::text IN ('FALTANTE', 'PEDIDO', 'EN_BODEGA')) AS faltantes_abiertos
  FROM r
  JOIN pendings p ON p.id = r."pendingId"
  JOIN products pr ON pr.id = p."productId"
 GROUP BY p.id, pr.name, pr."orionCode"
HAVING NOT bool_or(r.later_entry)
 ORDER BY p."createdAt"
-- <<< diagnostico-reservas-fantasma
;
ROLLBACK;
SQL
```

Para elegir el actor:

```bash
docker compose exec -T postgres sh -lc 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT id, email, role FROM users
 WHERE role::text IN ('ADMIN', 'SUPERADMIN') AND active AND "archivedAt" IS NULL;
SQL
```

El diagnóstico **no decide nada**. Con la lista en la mano, bodega verifica
físicamente cada producto. Entran en la lista solo los pendientes cuyo stock
**no** está para ese cliente. Un pendiente con `facturado > 0`, `entregado > 0`
o `asignaciones > 0` no es candidato, y la herramienta lo rechaza igual.

Revisá también `cliente`. Si dice `CONTACTADO`, al cliente ya le avisaron que
estaba listo. Liberar no cambia ese estado: avisale vos que vuelve a esperar.

## Paso 3 — Backup de producción

En producción (`vpsovhcloudilasesorias`):

```bash
bash scripts/backup-data.sh
cd backups/data
sha256sum <archivo.tar.gz> > <archivo.tar.gz>.sha256
sha256sum --check <archivo.tar.gz>.sha256
cd /opt/docker/swdrogueriaespecifica
```

El checksum se genera en el VPS de origen, desde el directorio del backup y con
el nombre pelado, igual que en los demás runbooks de reparación. Sin backup
verificado, el runbook se detiene acá.

## Paso 4 — Ensayo en el VPS de pruebas (`vpsovhcloudsoprotelco`)

1. Copiá el `.tar.gz` y su `.sha256` y restauralo:

   ```bash
   scp <archivo.tar.gz> <archivo.tar.gz>.sha256 <vps-pruebas>:<destino>/
   bash scripts/restore-data.sh <destino>/<archivo.tar.gz>
   ```

2. Corré el diagnóstico del paso 2 sobre la copia restaurada y armá la lista de
   ids (la misma que vas a usar en producción).

3. Foto previa de los lotes afectados, para comprobar después que no cambiaron.
   El apply borra las reservas, así que la lista de lotes se fija **ahora**, en
   un archivo, y la foto de después (paso 7) reutiliza ese mismo archivo. No
   vuelvas a derivarla de `pending_inventory_reservations` después del apply:
   saldría vacía.

   ```bash
   IDS="'<id1>','<id2>'"   # la lista, entre comillas simples
   # 3a. Lista fija de lotes reservados por esos pendientes (un id por línea).
   docker compose exec -T postgres sh -lc 'psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     > /var/tmp/reservas-fantasma-lotes-ids.txt <<SQL
   SELECT DISTINCT "batchId" FROM pending_inventory_reservations
    WHERE "pendingId" IN ($IDS) ORDER BY 1;
   SQL
   LOTES="$(grep -E '^[a-z0-9]+$' /var/tmp/reservas-fantasma-lotes-ids.txt | sed "s/.*/'&'/" | paste -sd, -)"
   test -n "$LOTES" && echo "lotes: $LOTES" || echo "ninguna reserva: revisá la lista antes de seguir"
   # 3b. Foto de esos lotes.
   docker compose exec -T postgres sh -lc 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     > /var/tmp/reservas-fantasma-lotes-antes.txt <<SQL
   SELECT pb.id, pb."batchCode", pb.quantity FROM product_batches pb
    WHERE pb.id IN ($LOTES)
    ORDER BY pb.id;
   SQL
   ```

4. Dry-run (no escribe):

   ```bash
   docker compose run --rm --no-deps \
     -e DEPLOY_TARGET=vpsovhcloudsoprotelco -e HOST_HOSTNAME="$(hostname)" \
     release-phantom-claims --actor=<actor id> --pendings=<id1>,<id2> \
     | tee /var/tmp/reservas-fantasma-dry-run.txt
   echo "${PIPESTATUS[0]}"
   ```

   Por cada id, el informe imprime el producto, la disponibilidad y los
   contadores antes y después, cada reserva a borrar (lote, unidades y lote
   físico) y qué pasa con el faltante (crear, ajustar o conservar). La última
   línea es `Totales:`. Si la salida es 3, revisá los `rechazo ...` y sacá
   esos ids.

5. Apply:

   ```bash
   docker compose run --rm --no-deps \
     -e DEPLOY_TARGET=vpsovhcloudsoprotelco -e HOST_HOSTNAME="$(hostname)" \
     -e CONFIRM_REPAIR_APPLY=apply-phantom-claim-release \
     release-phantom-claims --actor=<actor id> --pendings=<id1>,<id2> --apply \
     | tee /var/tmp/reservas-fantasma-apply.txt
   echo "${PIPESTATUS[0]}"
   ```

6. Repetí el apply. Cada id tiene que responder `noop` y la salida tiene que ser
   0.

7. Postchecks:

   ```bash
   docker compose exec -T postgres sh -lc 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<SQL
   -- Cada id: ESPERANDO, 0/0, sin reservas y un faltante abierto por lo adeudado.
   SELECT p.id, p."availabilityStatus", p."inventoryReadyQuantity", p."reservedInventoryQuantity",
          (SELECT count(*) FROM pending_inventory_reservations r WHERE r."pendingId" = p.id) AS reservas,
          (SELECT string_agg(mi.status::text || ':' || (mi.quantity - mi."receivedQuantity"), ', ')
             FROM missing_items mi
            WHERE mi."originId" = p.id AND mi.status::text IN ('FALTANTE','PEDIDO','EN_BODEGA')) AS faltante
     FROM pendings p WHERE p.id IN ($IDS);
   -- Una auditoría por id liberado.
   SELECT "entityId", count(*) FROM audit_logs
    WHERE channel = 'release-phantom-claims' AND "entityId" IN ($IDS) GROUP BY 1;
   -- Ningún aviso nuevo para esos ids desde el apply.
   SELECT count(*) FROM notification_outbox
    WHERE "aggregateId" IN ($IDS) AND "createdAt" > now() - interval '1 hour';
   SQL
   ```

   Volvé a sacar la foto de lotes con la **misma** lista fija del paso 3
   (`/var/tmp/reservas-fantasma-lotes-ids.txt`, guardada antes del apply) y
   compará:

   ```bash
   LOTES="$(grep -E '^[a-z0-9]+$' /var/tmp/reservas-fantasma-lotes-ids.txt | sed "s/.*/'&'/" | paste -sd, -)"
   docker compose exec -T postgres sh -lc 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     > /var/tmp/reservas-fantasma-lotes-despues.txt <<SQL
   SELECT pb.id, pb."batchCode", pb.quantity FROM product_batches pb
    WHERE pb.id IN ($LOTES)
    ORDER BY pb.id;
   SQL
   diff /var/tmp/reservas-fantasma-lotes-{antes,despues}.txt
   ```

   `diff` no tiene que mostrar ninguna diferencia: los mismos lotes, con las
   mismas cantidades.

8. En la aplicación, cada pendiente aparece en espera (no en amarillo) y su
   faltante figura en Abastecimiento.

Si algo del ensayo no coincide con lo esperado, **no pases a producción**.

## Paso 5 — Producción (`vpsovhcloudilasesorias`)

Hacelo fuera del horario de atención y con la aplicación detenida. Así el dump
del deploy es el punto exacto de vuelta atrás.

1. Deploy (paso 1) del mismo commit ensayado. `deploy.sh` imprime
   `✓ Respaldo verificado: backups/drogueria-db-before-deploy-<fecha>.sql.gz`.
   Anotá esa ruta: es el rollback. Apenas termina:

   ```bash
   docker compose stop web
   docker compose build release-phantom-claims
   ```

2. Diagnóstico del paso 2. Confirmá que los ids elegidos siguen apareciendo.
3. Foto de lotes (paso 4.3).
4. Dry-run con `DEPLOY_TARGET=vpsovhcloudilasesorias` (paso 4.4). Comparalo
   con el del ensayo. Si un id cambió de plan o aparece un rechazo, detenete y
   revisalo.
5. Apply con `DEPLOY_TARGET=vpsovhcloudilasesorias` y la confirmación (paso
   4.5).
6. Repetí el apply: todo `noop` (paso 4.6).
7. Postchecks (paso 4.7).
8. Encendé la aplicación:

   ```bash
   docker compose up -d --no-deps --no-recreate web
   ```

## Rollback

La herramienta no tiene una vuelta atrás parcial. La auditoría guarda qué
reservas se borraron, pero recrearlas a mano sería volver a crear el defecto.
El rollback es restaurar la base completa al dump del deploy:

```bash
docker compose stop web
gunzip -c backups/drogueria-db-before-deploy-<fecha>.sql.gz \
  | docker compose exec -T postgres sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Es el mismo comando que imprime `deploy.sh`. El dump es SQL plano con
`--clean --if-exists`, así que reemplaza todas las tablas.

- El dump se tomó **antes** de las migraciones del deploy. Si ese deploy trajo
  migraciones, aplicalas de nuevo antes de levantar la aplicación:
  `docker compose run --rm --no-deps migrate`.
- Todo lo escrito después del dump se pierde. Por eso el paso 5 corre con la
  aplicación detenida desde el deploy.
- Si la aplicación estuvo encendida después del apply, el dump del deploy ya no
  es un punto exacto. Restaurá en cambio el `.tar.gz` del paso 3, o uno tomado
  con `scripts/backup-data.sh` justo antes del apply:
  `bash scripts/restore-data.sh <archivo.tar.gz>` (ver
  `RUNBOOK-RESTAURACION.md`). Esa restauración también pierde lo escrito
  después del backup.

Después del rollback:

```bash
docker compose up -d --no-deps --no-recreate web
```

Repetí el diagnóstico del paso 2. Los ids tienen que volver a aparecer
reservados.
