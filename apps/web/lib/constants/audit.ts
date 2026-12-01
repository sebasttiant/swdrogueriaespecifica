// --------------------------------------------------------------------------
// Acciones y módulos canónicos de auditoría.
// `AuditLog.action` y `AuditLog.module` son String en Prisma; estas constantes
// son la fuente de verdad tipada. Crecen por fase sin migración de base.
// --------------------------------------------------------------------------

export const AUDIT_MODULES = {
  AUTH: "auth",
  PRODUCTOS: "productos",
  PENDIENTES: "pendientes",
  FALTANTES: "faltantes",
  ENTRADAS: "entradas",
  REPORTES: "reportes",
  AUDITORIA: "auditoria",
  USUARIOS: "usuarios",
  ADMIN: "admin",
} as const;

export type AuditModule = (typeof AUDIT_MODULES)[keyof typeof AUDIT_MODULES];

export const AUDIT_ACTIONS = {
  // Auth
  LOGIN: "auth.login",
  LOGOUT: "auth.logout",
  LOGIN_FAILED: "auth.login.failed",
  // Productos
  PRODUCT_CREATE: "product.create",
  PRODUCT_UPDATE: "product.update",
  PRODUCT_DEACTIVATE: "product.deactivate",
  // Identidad de producto. Acuñar el SKU interno es un acto distinto de crear
  // un producto de catálogo: lo que nace acá es la identidad con la que después
  // se mueve todo el inventario del producto.
  SKU_ONBOARD: "sku.onboard",
  // Vínculo con el código Orion. El remapeo deja DOS entradas —una por
  // producto— porque quien audite el que perdió el código tiene que poder ver
  // por qué lo perdió, sin reconstruirlo desde la historia del otro.
  SKU_ORION_LINK: "sku.orion.link",
  SKU_ORION_RELINK: "sku.orion.relink",
  SKU_ORION_RELEASE: "sku.orion.release",
  // Corrección de un código mal cargado. Distinta de RELINK, que mueve un
  // código de un producto a otro: acá el producto es el mismo y lo que cambia
  // es su código. Se separan porque responden preguntas distintas al auditar.
  SKU_ORION_FIX: "sku.orion.fix",
  // Reasignación de un lote físico al producto sobreviviente durante la
  // consolidación de identidades Orión. Conserva id y cantidad; si el código
  // genérico colisiona, el asiento guarda también la grafía anterior y nueva.
  INVENTORY_BATCH_REASSIGN: "inventory.batch.reassign",
  // Pendientes
  PENDING_CREATE: "pending.create",
  PENDING_IDENTITY_DEFERRED: "pending.identity.deferred",
  PENDING_STATUS_CHANGE: "pending.status.change",
  PENDING_DELIVERED: "pending.delivered",
  PENDING_CANCELLED: "pending.cancelled",
  // Tramo comercial: contactar al cliente y facturarle. Son transiciones
  // propias, no variantes de `PENDING_STATUS_CHANGE` (que es del eje de
  // compras): facturar es lo que habilita la entrega, así que necesita su
  // propia respuesta a quién, cuándo y por cuánto.
  PENDING_CONTACTED: "pending.contacted",
  PENDING_INVOICED: "pending.invoiced",
  // La EXCEPCIÓN: facturar por encima del stock facturable, con confirmación
  // explícita. Va aparte de `PENDING_INVOICED` para que la bitácora la separe
  // de una factura normal, y se escribe adentro de la transacción de la factura.
  PENDING_INVOICED_WITHOUT_STOCK: "pending.invoiced_without_stock",
  // Corregir los datos del pedido. Distinto de cambiar de estado: acá lo que se
  // reescribe es la promesa (producto, cantidad, fecha, cliente), y por eso la
  // auditoría guarda el ANTES además del después.
  PENDING_UPDATE: "pending.update",
  // La observación de gerencia. Registra la VERSIÓN, nunca el texto: la
  // observación puede nombrar al cliente y la auditoría se exporta.
  PENDING_OBSERVATION: "pending.observation",
  // El depósito de compra (dónde se pidió). Guarda el antes y el después: es un
  // código de bodega, no un dato del cliente.
  PENDING_PURCHASE_DEPOSIT_UPDATED: "pending.purchase_deposit.updated",
  // Faltantes
  MISSING_AUTO_CREATE: "missing.auto.create",
  MISSING_CREATE: "missing.create",
  MISSING_STATUS_CHANGE: "missing.status.change",
  MISSING_CONFIRM_OK: "missing.confirm.ok",
  MISSING_ITEM_ORDERED: "missing.ordered",
  // Llegada FÍSICA a bodega. Es su propia acción y no se reusa la del reporte:
  // una la registra quien recibe la caja, la otra quien revisa la cola de
  // compras, y confundirlas haría imposible auditar después quién hizo qué.
  MISSING_ITEM_ARRIVED: "missing.arrived",
  // Descarte de un faltante duplicado o que ya no hace falta. Acción propia y
  // NO un alias de `MISSING_CONFIRM_OK`: descartar afirma que nadie lo va a
  // pedir, confirmar afirmaba que ya se pidió. Son hechos opuestos.
  MISSING_DISCARDED: "missing.discarded",
  MISSING_REPORT_CREATE: "missing.report.create",
  MISSING_REPORT_LINKED: "missing.report.linked",
  // Salida rápida de la cola de revisión, sin pasar por el catálogo. NO son
  // alias de `MISSING_REPORT_LINKED`: vincular genera un faltante canónico,
  // esto solo registra la decisión de gerencia sobre el reporte.
  MISSING_REPORT_ORDERED: "missing.report.ordered",
  MISSING_REPORT_DISCARDED: "missing.report.discarded",
  // La mercadería llegó y gerencia cerró el reporte a mano. Distinto de
  // `MISSING_CLOSED_BY_ENTRY`: allá lo cierra el stock, acá una persona.
  MISSING_REPORT_RECEIVED: "missing.report.received",
  // Entradas
  ENTRY_CREATE: "entry.create",
  // Corrección manual del stock de un lote. Acción PROPIA y no una variante de
  // `ENTRY_CREATE`: una entrada tiene una factura y mercadería física detrás,
  // un ajuste declara que el sistema y la realidad no coinciden. Confundirlas
  // haría imposible responder después "¿cuánto entró de verdad este mes?".
  INVENTORY_ADJUST: "inventory.adjust",
  // One-time #332 repair: units that legacy reception subtracted from a batch
  // while they stayed on the shelf are returned to its physical total. Its own
  // action so it is never confused with a counted adjustment.
  INVENTORY_INVARIANT_RESTORE: "inventory.invariant.restore",
  // Recepción física aceptada explícitamente aunque el producto todavía no
  // tenga código de Orión. Es distinta de ENTRY_CREATE porque debe vivir en la
  // misma transacción que el inventario: si falta este testigo, no entra stock.
  ENTRY_IDENTITY_DEFERRED: "entry.identity.deferred",
  MISSING_CLOSED_BY_ENTRY: "missing.closed.by.entry",
  // Reportes / archivos
  REPORT_EXPORT: "report.export",
  FILE_IMPORT: "file.import",
  // Usuarios (gestión por ADMIN / SUPERADMIN)
  USER_CREATE: "user.create",
  USER_UPDATE: "user.update",
  USER_ACTIVATE: "user.activate",
  USER_DEACTIVATE: "user.deactivate",
  USER_ARCHIVE: "user.archive",
  USER_RESTORE: "user.restore",
  // Admin
  ADMIN_CHANGE: "admin.change",
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
