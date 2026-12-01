# Runbook — Reparación de identidad duplicada en Pendientes

Reparación auditada del incidente de octubre de 2026: `SEDATIF PC X 40 TABLETAS`
quedó con varios productos manuales indistinguibles, un pendiente atado al
producto equivocado y bodega sin poder recibirlo.

Este runbook **no ejecuta nada en producción por sí mismo**. Cada mutación es
una decisión humana explícita y queda registrada acá.

## Antes de empezar

Lo que esta reparación **no** hace, a propósito:

- No borra filas. Los duplicados quedan desactivados y marcados para revisión.
- No fusiona productos parecidos. Solo toca exactamente lo que el manifiesto nombra.
- No mueve stock ni lotes. El producto que conserva el stock es el que sobrevive.
- No normaliza variantes de código. `A15637`, `A-15637` y `15637` **no** son lo mismo.

Si algo de la base dejó de coincidir con el manifiesto revisado, la herramienta
se detiene con motivos y no escribe. Reparar una base que ya no reconocés es
cómo un incidente se convierte en dos.

## Paso 1 — Desplegar el fix preventivo primero

El fix de la aplicación va **antes** que la reparación de datos. Si entra al
revés, la pantalla sigue creando duplicados mientras limpiás los anteriores.

Orden de los PR encadenados:

1. Recuperación del dueño del código de Orión.
2. Búsqueda completa del catálogo en captura.
3. Prevención de productos manuales duplicados.
4. Herramienta de reparación (este runbook).

## Paso 2 — Backup verificado de producción

En el VPS de producción (`vpsovhcloudilasesorias`):

```bash
bash scripts/backup-data.sh
```

`backup-data.sh` **no** genera el `.sha256`. `restore-data.sh` sí lo busca como
archivo hermano y, si falta, te obliga a aceptar a mano una copia cuya
integridad nadie comprobó. Generá el checksum vos, en el VPS de origen, sobre
el archivo recién creado:

```bash
cd <directorio-del-backup>
sha256sum <archivo.tar.gz> > <archivo.tar.gz>.sha256
sha256sum --check <archivo.tar.gz>.sha256
```

El `cd` no es decorativo. `restore-data.sh` exige que el nombre guardado
dentro del `.sha256` sea el del archivo que le pasás; si generás el sidecar
con una ruta larga, queda esa ruta escrita adentro, en el VPS de pruebas ya no
coincide y el script aborta por formato inválido. Generálo siempre desde el
directorio del backup, con el nombre pelado.

El checksum se calcula **donde se creó el archivo**. Calcularlo después de
copiarlo solo demuestra que el archivo es igual a sí mismo: no detecta una
transferencia corrupta, que es justo lo que el gate existe para detectar.

Verificá antes de seguir:

- El `.tar.gz` existe y `sha256sum --check` responde `OK`.
- El tamaño es coherente con los backups anteriores.

Sin backup verificado, el runbook se detiene acá.

## Paso 3 — Restaurar ese backup en el VPS de pruebas

Copiá al VPS de pruebas (`vpsovhcloudsoprotelco`) **los dos archivos**, el
`.tar.gz` y su `.sha256` hermano. Sin el sidecar, `restore-data.sh` pide
aceptación explícita de integridad no autenticada y el gate del paso 2 queda
sin efecto:

```bash
scp <archivo.tar.gz> <archivo.tar.gz>.sha256 <vps-pruebas>:<destino>/
```

Ya en el VPS de pruebas, con ambos archivos en el mismo directorio:

```bash
bash scripts/restore-data.sh <archivo.tar.gz>
```

El script valida el checksum solo. Si reporta diferencia, la copia se corrompió
en tránsito: volvé a transferir, no sigas.

El dry-run se hace **sobre la copia restaurada**, nunca contra producción.

## Paso 4 — Reconstruir el manifiesto contra la copia restaurada

Los IDs se leen de la base que vas a reparar, no se copian de un documento
viejo. Contra la copia restaurada:

```sql
-- Productos que comparten el nombre del incidente
SELECT id, code, name, "orionCode", active, "needsReview", "createdAt"
  FROM products
 WHERE name ILIKE '%SEDATIF PC%'
 ORDER BY "createdAt";

-- Stock por producto, en LOS DOS modelos de inventario. Mirar solo uno
-- esconde stock en el que el cutover esté usando.
SELECT p.id,
       p.code,
       COALESCE((SELECT SUM(b.quantity) FROM product_batches b
                  WHERE b."productId" = p.id), 0) AS stock_legado,
       COALESCE((SELECT SUM(l."onHand") FROM lots l
                  WHERE l."productId" = p.id), 0) AS stock_canonico,
       (SELECT count(*) FROM inventory_entries e
         WHERE e."productId" = p.id) AS entradas
  FROM products p
 WHERE p.name ILIKE '%SEDATIF PC%'
 ORDER BY p."createdAt";

-- TODOS los pendientes y faltantes ABIERTOS de esos productos. La lista tiene
-- que entrar completa en el manifiesto: la herramienta se niega si queda uno
-- afuera, porque quedaría colgado de un producto desactivado.
SELECT id, "productId", status, quantity FROM pendings
 WHERE "productId" IN (<ids>) AND status IN ('PENDIENTE', 'PARCIAL');
SELECT id, "productId", status, quantity FROM missing_items
 WHERE "productId" IN (<ids>) AND status IN ('FALTANTE', 'PEDIDO', 'EN_BODEGA');
```

Escribí el manifiesto con lo que acabás de leer:

```json
{
  "actorId": "<usuario que ejecuta la reparación>",
  "targetProductId": "<el producto CON stock>",
  "expectedTargetOrionCode": "<el código que tiene AHORA>",
  "canonicalOrionCode": "A15637",
  "duplicateProductIds": ["<duplicados sin stock>"],
  "pendingIds": ["<pendientes abiertos a reasignar>"],
  "missingItemIds": ["<faltantes abiertos a reasignar>"]
}
```

`expectedTargetOrionCode` es la guarda de drift: es lo que afirmás haber visto.
Si la base dice otra cosa cuando ejecutes, la reparación se niega.

## Paso 5 — Dry-run en el VPS de pruebas

```bash
cd /opt/docker/swdrogueriaespecifica
DEPLOY_TARGET=vpsovhcloudsoprotelco \
  ./scripts/run-product-identity-repair.sh repair.json
```

El wrapper comprueba el hostname, valida el JSON, monta el manifiesto en solo
lectura y ejecuta el servicio `repair`. Ese servicio usa la imagen construida
durante el deploy y recibe `DATABASE_URL` y `AUTH_SECRET` desde el `.env`
mediante Compose. No exportes ni imprimas secretos en la terminal.

Sin `--apply` no escribe nada. El plan imprime **cada ID**, no solo cantidades,
porque eso es lo que después vas a comparar contra producción.

**Guardá la salida del dry-run.** Es el artefacto que se compara en el paso 8.

Confirmá que dice exactamente:

- `orionCode`: del código con guion al canónico `A15637`.
- los IDs de pendientes a reasignar que esperabas, uno por uno.
- los IDs de faltantes a reasignar que esperabas, uno por uno.
- los IDs de productos a desactivar que esperabas, uno por uno.

Si aparecen bloqueos, **no fuerces nada**: volvé al paso 4. Los bloqueos son la
herramienta diciendo que la base no es la que vos describiste.

## Paso 6 — Aplicar en el VPS de pruebas

```bash
cd /opt/docker/swdrogueriaespecifica
DEPLOY_TARGET=vpsovhcloudsoprotelco \
CONFIRM_REPAIR_APPLY=apply-product-identity-repair \
  ./scripts/run-product-identity-repair.sh repair.json --apply
```

Repetir este mismo comando después de una aplicación correcta debe devolver
`Estado: noop` y `No había cambios pendientes; no se escribió nada.`

## Paso 7 — Validar el resultado en pruebas

Esto es lo que decide si la reparación sirve. Contra la copia reparada:

- El producto objetivo tiene `orionCode = 'A15637'` y su `identityVersion` subió uno.
- Sus 2 unidades de stock siguen ahí, en el mismo lote.
- Los duplicados no tienen pendientes ni faltantes abiertos colgando.
- El pendiente afectado apunta al producto objetivo.
- El faltante afectado apunta al producto objetivo.
- Los duplicados están `active = false` y siguen existiendo.
- Hay una entrada de auditoría por cada efecto.

Y en la aplicación, con el fix desplegado:

- Bodega puede recibir el pendiente afectado.
- Capturar `SEDATIF PC X 40 TABLETAS` encuentra el producto existente por
  nombre, por código interno y por `A15637`.
- Intentar crearlo como manual muestra la alerta y obliga a elegir o confirmar.

Si algo de esta lista falla, la reparación **no** se lleva a producción.

## Paso 8 — Producción

Solo con el paso 7 completo y aprobado.

### La ventana de mantenimiento abarca TODO el paso 8

El único rollback disponible es restaurar el backup de 8.2, y
`restore-data.sh` hace `DROP DATABASE … WITH (FORCE)` y la recrea: reemplaza
la base **entera**, no solo los productos reparados. Todo lo que se haya
escrito después de ese backup — pendientes de otros clientes, entradas de
mercadería, entregas — desaparece con la vuelta atrás.

Por eso la ventana **no** es "nadie toca esos productos mientras corre la
reparación". Es una ventana de mantenimiento **de toda la base**, que abre
**antes** del backup de rollback y cierra recién cuando la validación en
producción terminó bien. Fuera de esa regla, revertir destruye trabajo
legítimo de gente que no tuvo nada que ver con el incidente.

En la práctica: elegí un horario sin operación, avisá al mostrador y a bodega,
y no reabras hasta el punto 8.8.

1. **Abrir la ventana de mantenimiento de toda la base.** Nadie escribe:
   ni Call Center, ni bodega, ni gerencia. Desde acá hasta 8.8.
2. Backup fresco de producción (`scripts/backup-data.sh`) **con la ventana ya
   abierta**, más su `.sha256` generado y verificado como en el paso 2. Este
   es el backup de rollback: si se toma antes de cerrar las escrituras, no
   sirve para revertir sin pérdida.
3. Reconstruir el manifiesto **contra producción** corriendo de nuevo las
   consultas del paso 4. No se copian los IDs del manifiesto de pruebas: la
   copia restaurada y producción divergieron desde el momento del backup.
4. Dry-run en producción con el wrapper del paso 5, declarando explícitamente
   `DEPLOY_TARGET=vpsovhcloudilasesorias`. Leer el plan **ID por ID**.
5. Comparar esa salida contra la del paso 5. `--apply` únicamente si los IDs
   coinciden con los validados en pruebas. Si aparece un ID nuevo, algo pasó
   después del backup: cerrá sin aplicar y volvé al paso 2 con una ventana
   nueva.
6. Ejecutar el wrapper del paso 6 con
   `DEPLOY_TARGET=vpsovhcloudilasesorias`, `--apply` y la confirmación exacta.
7. Repetir las validaciones del paso 7 contra producción.
8. **Cerrar la ventana** recién con esas validaciones en verde. Desde este
   punto el rollback por restauración ya no es seguro: cualquier escritura
   posterior se perdería al revertir.

Si no se puede sostener una ventana de base completa, la reparación **no se
lleva a producción** hasta tener una: no hay forma de revertir sin descartar
trabajo ajeno, y eso convierte un incidente en dos.

La reparación es idempotente: una segunda ejecución del mismo manifiesto
encuentra `noop` y no escribe auditoría.

## Si algo sale mal

La reparación corre en una sola transacción: o entra completa con su
auditoría, o no entra. Si quedó aplicada y hay que revertirla, se restaura el
backup del paso 8.2 — no se "des-reparan" filas a mano.

Esa restauración reemplaza la base completa, así que solo es segura dentro de
la ventana de mantenimiento descrita en el paso 8: con la ventana abierta no
hay escrituras intermedias que perder. Si la ventana ya se cerró y después
aparece un problema, **no** restaures: la pérdida de las escrituras posteriores
sería peor que el defecto. En ese caso, pará, revisá la auditoría — hay un
asiento por cada efecto, con su estado previo real — y decidí una corrección
dirigida sobre esas filas.

---

## Reparación masiva de identidad Orión (`repair-codes` → `repair-merges`)

Segunda reparación, distinta de la de SEDATIF de arriba: lleva los códigos de
Orión a la forma canónica `A` + número y fusiona los productos que comparten el
mismo número escrito distinto. Medido en producción: 73 grupos en conflicto
(185 productos) y 204 códigos fuera de forma canónica.

**Primero el VPS de pruebas, con una copia real de producción. Producción
solo después de una aprobación explícita del resultado en pruebas.**

### Qué hace y qué no

- `repair-codes` renombra un producto cuando nadie más reclama su número. No
  fusiona nada.
- `repair-merges` fusiona productos activos con el mismo número: elige
  sobreviviente, libera los códigos de los perdedores, canoniza el
  sobreviviente, reasigna pendientes y faltantes abiertos y desactiva (no borra)
  los perdedores. Corre **siempre después** de `repair-codes`.
- El wrapper corre `repair-merges --consolidate-stock`: un grupo con stock en
  **más de una copia** se consolida en el sobreviviente **sin crear ni borrar
  lotes**. Cada `ProductBatch` conserva su `id` y su cantidad; solo cambia de
  producto. Por eso las reservas (`pending_inventory_reservations`) y las
  asignaciones (`inventory_allocations`) siguen apuntando al mismo lote, y las
  `inventory_entries` de ese lote pasan al mismo producto.
- Si el código de lote ya existe en el sobreviviente (en producción, los 59
  casos son `SIN LOTE`), el lote movido se renombra de forma determinista a
  `SIN LOTE [ORION-MERGE:<id del lote>]` para respetar
  `UNIQUE(productId, batchCode)`. Los demás códigos no cambian.
- Cada lote movido deja un asiento `inventory.batch.reassign` con producto y
  código antes/después, cantidad y entradas actualizadas.
- Un grupo con stock en el ledger canónico (`lots`) queda `bloqueado`: esta
  reparación no reescribe ese ledger. (Medido en producción: 0 casos.)
- Sin `--consolidate-stock` la herramienta mantiene el comportamiento anterior:
  un grupo con stock en varias copias queda `bloqueado` y no se mueve nada.
- Los códigos fuera de convención que solo difieren en mayúsculas
  (`Ori-8842a` / `ORI-8842A`) van a **revisión manual**: ninguna herramienta
  los agrupa, renombra ni fusiona.
- `repair-claims` **no** forma parte de este flujo. No lo ejecutes.

### Guardas (en las dos herramientas y en el wrapper)

| Guarda | Qué exige |
| --- | --- |
| Responsable | `--actor` = SUPERADMIN existente, activo y no archivado. Se valida **también en dry-run**. |
| Preflight | Antes de la primera escritura se predicen los choques con el índice único de `orionCode`, incluido el código canónico que ya ocupa un producto **inactivo**. Con un solo bloqueo, apply se niega **entero**, sin escribir. |
| Confirmación | `--apply` solo no alcanza. Dentro del contenedor: `ORION_REPAIR_CONFIRM=apply-orion-code-normalization` (codes) o `apply-orion-conflict-merge` (merges sin consolidación). Con `--consolidate-stock` la confirmación es otra, `apply-orion-stock-consolidation`; la vieja se rechaza. El wrapper los pasa con `docker compose run -e`, por invocación; nunca se guardan en el archivo de entorno ni en `docker-compose.yml`. |
| Flujo | El wrapper exige `CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair` para `--apply`. |
| Producción | Un host de producción exige además `ORION_REPAIR_PRODUCTION_APPROVED=approved-after-test-vps-validation`, incluso para el dry-run, porque detener web ya es una ventana de mantenimiento. |

Códigos de salida de `repair-codes` y `repair-merges`:

| Código | Significado |
| --- | --- |
| 0 | dry-run sin bloqueos, o apply terminado |
| 1 | falla inesperada, o corte a mitad de apply |
| 2 | uso inválido o guarda rechazada (actor, confirmación, argumentos) |
| 3 | el preflight encontró bloqueos (el dry-run los lista y apply se niega sin escribir), o algún grupo cambió durante apply: su transacción hace rollback y el informe lo lista en `fallos durante apply` |

`scripts/run-orion-identity-repair.sh` usa los mismos códigos. Cualquier
precondición del entorno que falle (host, commit, backup, postcheck) sale con 1.

### O1 — VPS de pruebas (`vpsovhcloudsoprotelco`)

1. **Deploy del commit a validar** en pruebas, con
   `DEPLOY_TARGET=vpsovhcloudsoprotelco EXPECTED_SHA=<sha> ./deploy.sh`. El deploy
   construye `repair-codes` y `repair-merges`.
2. **Backup de producción con checksum**, y restauración en pruebas, como en
   los pasos 2 y 3 de arriba: `backup-data.sh` en producción, `sha256sum` desde
   el directorio del backup, copia de los dos archivos y
   `bash scripts/restore-data.sh <archivo.tar.gz>` en pruebas. Ese mismo
   `.tar.gz` (con su `.sha256` al lado) es el `BACKUP_FILE` del wrapper y el
   punto de rollback.
3. **Elegir el responsable** contra la copia restaurada:

   ```sql
   SELECT id, email FROM users
    WHERE role = 'SUPERADMIN' AND active AND "archivedAt" IS NULL;
   ```

4. **Dry-run completo** (por defecto; no escribe):

   ```bash
   cd /opt/docker/swdrogueriaespecifica
   DEPLOY_TARGET=vpsovhcloudsoprotelco \
   EXPECTED_SHA=$(git rev-parse HEAD) \
   BACKUP_FILE=<ruta>/drogueria-data-backup-<fecha>.tar.gz \
     ./scripts/run-orion-identity-repair.sh <superadmin id> \
     | tee /var/tmp/orion-dry-run.txt
   ```

   El wrapper verifica el host, el commit y el árbol limpio, y comprueba el
   `.sha256`. Después construye las imágenes, detiene web, toma la foto de
   conteos y stock y corre `repair-codes` y luego `repair-merges` en dry-run.
   Con la foto sin cambios, reinicia web.

   Leé `/var/tmp/orion-dry-run.txt` completo. Se guarda fuera del repositorio
   para que la guarda del árbol limpio no bloquee la siguiente corrida. Revisá
   renombres, merges, `bloqueados` con su motivo, `revisión manual`, `bloqueos
   de preflight` y la línea `totales:`.

   - **Salida 3**: hay bloqueos de preflight. **No apliques.** Cada línea dice
     qué producto necesita qué código y quién lo ocupa (por ejemplo, un
     producto inactivo). Decidilo a mano, por ejemplo con `db:repair:identidad`,
     y repetí el dry-run hasta que salga 0.
   - **Salida 0**: el plan es aplicable. Los `bloqueados` por stock y la
     `revisión manual` son esperables; quedan intactos.

   Con `| tee`, el código de salida que muestra el shell es el de `tee`:
   usá `echo "${PIPESTATUS[0]}"` justo después para ver el del wrapper.

5. **Apply en pruebas**:

   ```bash
   DEPLOY_TARGET=vpsovhcloudsoprotelco \
   EXPECTED_SHA=$(git rev-parse HEAD) \
   BACKUP_FILE=<ruta>/drogueria-data-backup-<fecha>.tar.gz \
   CONFIRM_ORION_IDENTITY_REPAIR=apply-orion-identity-repair \
     ./scripts/run-orion-identity-repair.sh <superadmin id> --apply \
     | tee /var/tmp/orion-apply.txt
   ```

   Repite los dos dry-runs. Después aplica `repair-codes` y **luego**
   `repair-merges --consolidate-stock`, y corre los postchecks: total de
   productos, filas y unidades de `product_batches`, stock canónico (`lots`),
   filas y unidades de reservas y asignaciones, entradas, pendientes y
   faltantes **idénticos** a la foto previa. Con todo verde, reinicia web e imprime el
   comando exacto de rollback.

   Si algo falla **después de empezar a escribir**, web queda **detenida** a
   propósito y el script imprime:

   ```bash
   cd /opt/docker/swdrogueriaespecifica && bash scripts/restore-data.sh '<BACKUP_FILE>'
   ```

   Ese comando reemplaza la base **entera** por el backup. En pruebas es el
   camino normal para repetir el ensayo.

6. **Validar en pruebas**:
   - Repetir el dry-run del paso 4 debe dar `renombres (0)`, y en `merges` solo
     lo que haya quedado intencionalmente fuera.
   - Para dos grupos fusionados: el sobreviviente tiene `A<número>`, conserva
     su stock y recibió los pendientes y faltantes abiertos. Los perdedores
     siguen existiendo con `active = false` y `orionCode = NULL`.
   - En un grupo consolidado, la suma de `product_batches.quantity` del
     sobreviviente es la suma previa de todas las copias, los perdedores quedan
     con 0, y los `id` de lote, reservas y asignaciones son los mismos.
   - Un grupo `bloqueado` conserva sus copias y su stock **intactos**.
   - Hay un asiento de auditoría por efecto, firmado por el `--actor`.
   - En la aplicación: capturar un pendiente con un número que estaba
     duplicado no vuelve a dar `ORION_CONFLICT`.

   Si algo de esta lista falla, se restaura el backup y **no** se va a
   producción.

### O2 — Producción (`vpsovhcloudilasesorias`), solo con aprobación explícita

Solo con O1 completo y aprobado explícitamente. Vale la regla de la sección
**La ventana de mantenimiento abarca TODO el paso 8** de arriba: el único
rollback restaura la base completa, así que la ventana de toda la base abre
**antes** del backup y cierra recién con la validación en verde.

1. Abrir la ventana. Nadie escribe.
2. Backup fresco con la ventana abierta, más su `.sha256` verificado.
3. Dry-run con el wrapper, declarando `DEPLOY_TARGET=vpsovhcloudilasesorias` y
   `ORION_REPAIR_PRODUCTION_APPROVED=approved-after-test-vps-validation`.
   Compararlo con `orion-dry-run.txt` de pruebas. Si aparece un bloqueo nuevo,
   o una diferencia que no se explique por la operación posterior al backup,
   cerrá sin aplicar.
4. Apply con el mismo comando que en O1.5, más
   `ORION_REPAIR_PRODUCTION_APPROVED=approved-after-test-vps-validation`.
5. Validaciones de O1.6 contra producción. Cerrar la ventana solo en verde.
   Cerrada la ventana, **no** se restaura: cualquier corrección se hace
   dirigida, leyendo la auditoría.
