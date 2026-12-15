// --------------------------------------------------------------------------
// Servicio de pendientes (server-only). Boundary de negocio del caso de uso
// "registrar un pendiente".
//
// Regla vigente (confirmación explícita de bodega): todo pendiente nuevo nace
// ESPERANDO y genera, en el mismo acto, un faltante por TODA la cantidad
// pedida. El stock histórico de `product_batches` no lo habilita: solo una
// entrada/confirmación real de bodega asigna inventario. (Antes, Fase 2
// reclamaba stock local al nacer y creaba el faltante solo por el déficit.)
// Esta lógica vive acá, nunca en la UI ni en la Server Action. La acción solo
// orquesta validación, permisos y auditoría sobre el resultado.
//
// No descuenta stock ni cambia estados: eso es de fases siguientes.
// --------------------------------------------------------------------------

import {
  type Pending,
  type MissingItem,
  type PendingStatus,
  type Product,
  type PendingIdentityDeferral,
  type PendingPaymentMethod,
  type MissingItemStatus,
  type Prisma,
} from "@/lib/generated/prisma/client";
import {
  isManagementObservationChanged,
  isManagementObservationTooLong,
  normalizeManagementObservation,
} from "@/features/pendientes/management-observation";
import {
  cancelPending,
  countOpenPendings,
  countOverduePendings,
  countReadyToInvoicePendings,
  countUpcomingPendings,
  createPending,
  createPendingDelivery,
  findPendingByIdempotencyKey,
  findPendingDeliveryByIdempotencyKey,
  findPendingInView,
  lockPendingForUpdate,
  listPendings,
  listPendingIdentityQueue,
  listUrgentPendings,
  listUsedZones,
  updatePendingAfterDelivery,
  updatePendingManagementStatus,
  type PendingAxisFilters,
  type PendingIdentityQueueRow,
  type PendingListItem,
  type PendingScope,
  lockOriginatedMissingItemStatuses,
  lockPendingForEdit,
  lockProductForPendingReference,
  readPendingProductId,
  findPendingObservation,
  setPendingManagementObservation,
  updatePendingDetails,
  updatePendingOperationalFields,
  type PendingForEdit,
  isClosedPendingStatus,
  lockPendingPurchaseDeposit,
  updatePendingPurchaseDeposit,
} from "@/server/repositories/pending.repository";
import { createProduct } from "@/server/repositories/product.repository";
import { normalizeOrionCode } from "@/server/domain/catalog/sku-identity";
import { findProductsSharingOrionIdentity } from "@/server/repositories/sku-review.repository";
import { createMissingItem } from "@/server/repositories/missing-item.repository";
import {
  consumePendingReservations,
  liveReservedQuantityForPending,
  lockProductBatches,
  lockReservationBatchesForPending,
  releasePendingReservations,
  reserveClaimableStockForPending,
  lockReservedQuantityForPending,
} from "@/server/repositories/product-batch.repository";
import { prisma } from "@/lib/db/prisma";
import { enqueuePendingAvailabilityNotification } from "@/server/services/notification-outbox.service";
import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";
import {
  recordAuditInTransaction,
  type TransactionalAuditWriter,
} from "@/server/services/transactional-audit.service";
import type { AuditContext } from "@/server/services/audit.service";
import type { Paginated } from "@/lib/pagination";
import {
  can,
  seesAllPendings,
  seesCustomerIdentityOf,
  USER_ROLES,
  type PendingActionScope,
} from "@/lib/auth/permissions";
import type { SessionRole } from "@/lib/auth/session";
import {
  nextPendingStatus,
  validateCancellation,
  validateDelivery,
  type DeliveryRejection,
} from "@/features/pendientes/delivery-rules";
import {
  type ManagementStatus,
} from "@/features/pendientes/management-status";
import { acceptsWaitlistDecision } from "@/features/pendientes/waitlist";
import { normalizeMissingReportName } from "@/features/faltantes/missing-report-name";

// Producto manual: no está en el catálogo, se crea al vuelo desde el pendiente.
//
// `orionCode` viaja en el ALTA del producto, no en un update posterior: un
// producto que nace con su identidad nunca existe sin ella, ni por un instante.
export type ManualProductInput = {
  name: string;
  unit: string;
  orionCode?: string;
};

// Entrada del caso de uso "registrar pendiente". El producto viene de UNA de dos
// formas excluyentes: `productId` (catálogo) o `manual` (se crea al vuelo).
export type RegisterPendingInput = {
  quantity: number;
  promisedAt: Date;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  note?: string;
  // Vendedor escrito a mano (cuentas compartidas). Solo descriptivo: NO entra
  // en la huella del intento —la idempotencia impide duplicados, no juzga este
  // texto— y nunca reemplaza a `createdById`.
  manualSellerName?: string;
  // Seguimiento del cliente. `zone` llega ya canonizada desde el schema.
  zone?: string;
  totalAmount?: number;
  paidAmount?: number;
  paymentMethod?: PendingPaymentMethod;
  createdById?: string | null;
  productId?: string;
  manual?: ManualProductInput;
  identitySkippedReason?: PendingIdentityDeferral;
  identitySkippedNote?: string;
  // Clave del INTENTO. Obligatoria para toda alta nueva; las filas históricas
  // siguen nullable únicamente por compatibilidad de datos.
  idempotencyKey: string;
  // T3: laboratorio solicitado por el cliente. Requerido en captura nueva.
  requestedLaboratoryId?: string;
};

/**
 * El código de Orion del producto manual ya es de OTRO producto.
 *
 * Lleva al dueño porque nombrarlo es lo único que convierte el rechazo en una
 * salida: sin el nombre, al operador solo le queda adivinar. El código NUNCA
 * se mueve —eso sería RELINK, una decisión explícita que la captura no tiene.
 */
export class ManualProductIdentityConflictError extends Error {
  constructor(readonly holder: { id: string; name: string }) {
    super(`orion code already belongs to product ${holder.id}`);
    this.name = "ManualProductIdentityConflictError";
  }
}

export class ManualProductNameConflictError extends Error {
  constructor(
    readonly holder: Pick<Product, "id" | "name" | "code" | "orionCode" | "unit">,
  ) {
    super(`manual product name already belongs to provisional product ${holder.id}`);
    this.name = "ManualProductNameConflictError";
  }
}

export class PendingIdempotencyPayloadConflictError extends Error {
  constructor() {
    super("idempotency key was already used for a different pending payload");
  }
}

export type RegisterPendingDependencies = {
  writeAudit?: TransactionalAuditWriter;
};

// Prefijo de código para productos creados desde un pendiente manual. Sufijo
// aleatorio para no colisionar con el índice único `code` sin coordinar un
// contador. El ADMIN reemplaza este código por el real al revisar el producto.
function generateManualProductCode(): string {
  return `MAN-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

/**
 * Faltante = solo el déficit. Nunca negativo: si el stock alcanza, es 0.
 * Función pura para que la regla quede explícita y aislada de Prisma.
 */
export function computeMissingQuantity(
  requestedQuantity: number,
  sellableStock: number,
): number {
  return Math.max(requestedQuantity - sellableStock, 0);
}

export type CreatePendingResult = {
  pending: Pending;
  // El faltante generado por déficit, o null si había stock suficiente.
  missingItem: MissingItem | null;
  // El producto creado al vuelo (pendiente manual), o null si vino del catálogo.
  createdProduct: Product | null;
  sellableStock: number;
  missingQuantity: number;
  // true = este intento NO creó nada: su clave de idempotencia ya tenía un
  // pendiente. La acción usa esto para no auditar dos veces el mismo hecho.
  replayed: boolean;
};

// Minimización server-side: la identidad del cliente (nombre, teléfono y
// dirección) nunca llega al navegador —ni siquiera serializada en el HTML— para
// quien no puede verla. La decisión es POR FILA (`seesCustomerIdentityOf`):
// quien tiene `canViewCustomerIdentity` la ve siempre, y los demás solo en los
// pendientes que crearon. Desde que todos leen la cola entera (2026-09-30), un
// flag por pantalla solo podía elegir entre mostrarle a bodega los clientes de
// todos o esconderle los suyos.
//
// `zone` y los montos NO se minimizan, y es una decisión deliberada: la zona es
// un barrio (dato grueso de ruteo, no una dirección) y el saldo es lo que el
// operador tiene que cobrar al entregar. Tampoco el texto libre operativo
// —`note`, `managementObservation`, `cancelReason`—: gerencia aceptó (P1) que
// lo vea todo el personal interno aunque pueda contener datos personales.
// Nunca mutamos las filas del repositorio; devolvemos objetos nuevos. Helper
// compartido por todas las lecturas para que la regla viva en un solo lugar.

/**
 * Quién mira, para decidir la identidad fila por fila. Obligatorio en cada
 * lectura: que falte tiene que ser un error de tipos, nunca una fuga.
 */
export type CustomerIdentityViewer = { role: SessionRole; userId: string };

function minimizeCustomerIdentity(
  items: PendingListItem[],
  viewer: CustomerIdentityViewer,
): PendingListItem[] {
  return items.map((item) =>
    seesCustomerIdentityOf(viewer.role, viewer.userId, item.createdBy?.id)
      ? item
      : { ...item, customerName: null, customerPhone: null, customerAddress: null },
  );
}

export async function getPendings(params: {
  cursor?: string | null;
  take?: number;
  scope?: PendingScope;
  // Requerido (sin default): que falte debe ser un error de tipos, nunca una
  // fuga silenciosa de PII. La minimización se decide fila por fila.
  identityViewer: CustomerIdentityViewer;
  // Depósito de compra: viaja al repositorio, que lee la columna SOLO con esto
  // en `true`. Opcional a propósito: ausente, el dato no se lee.
  canViewPurchaseDeposit?: boolean;
  ownerId?: string;
  // Ejes de revisión: acotan QUÉ se lista, nunca QUIÉN puede verlo. El recorte
  // por dueño y la minimización de identidad siguen mandando igual.
  axes?: PendingAxisFilters;
  // Lista de espera: solo las filas cuyo cliente aceptó esperar. Mismo carácter
  // que los ejes — acota QUÉ se lista, no QUIÉN lo ve.
  waitlisted?: boolean;
  // El "ahora" del eje de entrega. La pantalla pasa UNO solo para que el
  // contador del chip y las filas de la lista hablen del mismo instante.
  now?: Date;
}): Promise<Paginated<PendingListItem>> {
  const { identityViewer, ...listParams } = params;
  const { items, nextCursor } = await listPendings(listParams);
  return { items: minimizeCustomerIdentity(items, identityViewer), nextCursor };
}

/**
 * El contador del chip "Listos para facturar" de Revisión de pendientes.
 *
 * Mismo alcance que el listado: la página pasa el `ownerId` del vendedor que no
 * ve la cola entera. Es un total dentro de ese alcance, independiente de los
 * otros filtros activos. No devuelve filas, así que no hay identidad que
 * minimizar.
 */
export async function getReadyToInvoiceCount(params: { ownerId?: string }): Promise<number> {
  return countReadyToInvoicePendings(params.ownerId);
}

/**
 * UN pendiente de la vista, buscado por id, con la MISMA autorización que el
 * listado: recorte por dueño y minimización de identidad del cliente.
 *
 * Lo usa Revisión de pendientes para poder mostrar la fila que alguien vino a
 * ver cuando quedó fuera de la página cargada. Sin esto, el enlace del aviso de
 * llegada apunta a un ancla inexistente en cuanto el pendiente baja del puesto
 * veinte, y el navegador no hace nada — el mismo síntoma que ya arreglamos una
 * vez, reapareciendo solo con los pedidos más viejos.
 *
 * `identityViewer` es obligatorio por el mismo motivo que en `getPendings`:
 * que falte tiene que ser un error de tipos, nunca una fuga.
 */
export async function getPendingInView(params: {
  id: string;
  identityViewer: CustomerIdentityViewer;
  canViewPurchaseDeposit?: boolean;
  scope?: PendingScope;
  ownerId?: string;
  axes?: PendingAxisFilters;
}): Promise<PendingListItem | null> {
  const { identityViewer, ...viewParams } = params;
  const found = await findPendingInView(viewParams);
  if (!found) return null;
  return minimizeCustomerIdentity([found], identityViewer)[0] ?? null;
}

/**
 * Zonas ya usadas, para sugerirlas en el alta. No es dato del cliente: es el
 * vocabulario de zonas de la droguería, así que no se minimiza por rol.
 */
export async function getUsedZones(): Promise<string[]> {
  return listUsedZones();
}

export type PendingDashboard = {
  openCount: number;
  overdueCount: number;
  upcomingCount: number; // Próximas: promisedAt within 24h, open
  urgent: PendingListItem[];
};

const DASHBOARD_URGENT_PENDING_LIMIT = 5;

// Resumen para el dashboard: cuántos pendientes abiertos hay, cuántos vencidos,
// cuántos próximos (24h) y los más urgentes. Las cuatro consultas van en paralelo.
//
// `urgent` hoy no se renderiza con el nombre del cliente, pero entregarle PII
// a un caller que mañana podría renderizarlo es cómo las fugas pasan por
// costumbre — minimizamos en el boundary, igual que en `getPendings`.
export async function getPendingDashboard(params: {
  identityViewer: CustomerIdentityViewer;
  scope?: "global" | "owner";
  ownerId?: string;
  now?: Date;
}): Promise<PendingDashboard> {
  const { identityViewer, scope = "global", ownerId, now = new Date() } = params;
  if (scope === "owner" && !ownerId) throw new Error("owner scope requires ownerId");
  const scopedOwnerId = scope === "owner" ? ownerId : undefined;
  const [openCount, overdueCount, upcomingCount, urgent] = await Promise.all([
    countOpenPendings(scopedOwnerId),
    countOverduePendings(now, scopedOwnerId),
    countUpcomingPendings(now, scopedOwnerId),
    listUrgentPendings(DASHBOARD_URGENT_PENDING_LIMIT, scopedOwnerId),
  ]);
  return {
    openCount,
    overdueCount,
    upcomingCount,
    urgent: minimizeCustomerIdentity(urgent, identityViewer),
  };
}

/**
 * Registra un pendiente y, si el stock vendible no alcanza, crea un faltante
 * por el déficit enlazado al pendiente (origin). Devuelve qué pasó para que la
 * capa de entrada audite cada efecto.
 *
 * Si el pendiente refiere a un producto MANUAL (no está en el catálogo), lo crea
 * al vuelo marcado para revisión (`needsReview`) y usa su id. Un producto nuevo
 * no tiene lotes, así que su stock es 0 y el faltante es la cantidad completa.
 *
 * ATÓMICO: alta del producto manual (si aplica), alta del pendiente, lectura de
 * stock y alta del faltante corren en UNA sola transacción interactiva. Si algo
 * falla, Prisma hace rollback y no queda un producto/pendiente huérfano.
 *
 * IDEMPOTENTE cuando el llamador manda `idempotencyKey`. El operador que
 * reintenta después de un error —o el navegador que reenvía tras un timeout— no
 * puede crear un segundo pendiente con la misma clave. La regla se apoya en el
 * índice único de la columna, no en una comprobación previa: la comprobación
 * sola perdería la carrera entre dos envíos simultáneos, porque ambos leerían
 * "no existe" antes de que ninguno insertara. Por eso hay DOS lecturas, una
 * antes (camino barato) y otra al chocar contra el índice (camino correcto).
 */
export async function replayPendingRegistration(
  data: RegisterPendingInput,
): Promise<CreatePendingResult | null> {
  if (data.identitySkippedNote?.trim() && !data.identitySkippedReason) {
    throw new Error("identitySkippedNote requires identitySkippedReason");
  }
  const normalized = withNormalizedIdentity(data);
  const existing = await findPendingByIdempotencyKey(normalized.idempotencyKey);
  if (!existing) return null;
  return replayRegistration(existing, requestFingerprint(normalized));
}

export async function registerPending(
  data: RegisterPendingInput,
  deps: RegisterPendingDependencies = {},
): Promise<CreatePendingResult> {
  const replayed = await replayPendingRegistration(data);
  if (replayed) return replayed;

  data = withNormalizedIdentity(data);
  const fingerprint = requestFingerprint(data);

  try {
    return await createPendingRegistration(data, fingerprint, deps);
  } catch (error) {
    // Camino correcto: perdimos la carrera contra otro envío con la MISMA clave.
    // El pendiente existe —lo creó el otro— así que esto es un éxito, no un
    // fallo: devolver error acá haría que el operador reintente algo ya hecho.
    if (isIdempotencyConflict(error)) {
      const winner = await findPendingByIdempotencyKey(data.idempotencyKey);
      if (winner) return replayRegistration(winner, fingerprint);

      // P2002 sin ganador por esta clave. NO se asume cuál índice fue: esta
      // transacción puede violar varios únicos —el `code` del producto manual
      // también lo es, y se genera acá con un sufijo aleatorio que puede
      // colisionar—, así que deducirlo por descarte sería frágil.
      //
      // Tampoco se mira `meta.target`: en Prisma 7 no es de fiar y el resto
      // del repositorio ya detecta P2002 por estructura. Se resuelve
      // preguntándole a la base quién tiene ese código. Si nadie lo tiene, el
      // conflicto fue de otro índice y el error sigue de largo sin disfrazarse.
      const holder = await holderOfManualOrionCode(data);
      if (holder) throw new ManualProductIdentityConflictError(holder);

      const nameHolder = await holderOfManualNormalizedName(data);
      if (nameHolder) throw new ManualProductNameConflictError(nameHolder);
    }
    throw error;
  }
}

/**
 * Deja la identidad del alta manual en su forma canónica, o falla.
 *
 * Este service se exporta y se llama directo, así que no puede confiar en que
 * alguien más ya validó: valida su propia entrada, igual que hace con la nota
 * huérfana unas líneas más arriba.
 *
 * El vacío es AUSENCIA, no un código. Guardarlo sería peor que rechazarlo: la
 * cadena vacía ocuparía la ranura del índice único y toda alta manual sin
 * código posterior chocaría contra un P2002 sin dueño a quien señalar —un
 * fallo genérico, irrecuperable, para siempre—.
 */
function withNormalizedIdentity(data: RegisterPendingInput): RegisterPendingInput {
  if (!data.manual) return data;

  const raw = data.manual.orionCode?.trim();
  // Sin código: no hay nada que canonizar y el aplazamiento decide solo.
  if (!raw) {
    return { ...data, manual: { ...data.manual, orionCode: undefined } };
  }

  if (data.identitySkippedReason) {
    // Un aplazamiento afirma que NO se pudo conseguir el código. Junto a un
    // código que sí vino, esa afirmación es falsa —y queda guardada como
    // historia permanente del pendiente, contradiciendo al producto para
    // siempre. Es una contradicción, no una preferencia a resolver.
    throw new Error("manual.orionCode and identitySkippedReason are exclusive");
  }

  // Tira `SkuIdentityError` ante espacios internos o exceso de longitud. Se
  // usa la regla del DOMINIO y no una copia: dos definiciones de qué es un
  // código válido terminan aceptando lo que la base rechaza.
  return { ...data, manual: { ...data.manual, orionCode: normalizeOrionCode(raw) } };
}

/** El producto que hoy tiene el código que el alta manual quiso usar, si hay. */
async function holderOfManualOrionCode(
  data: RegisterPendingInput,
): Promise<{ id: string; name: string } | null> {
  // Rama catálogo: esta transacción NO escribió ningún `orionCode`, así que
  // un P2002 de acá nunca es un conflicto de identidad por más que el llamador
  // haya adjuntado un `manual` que no se usó. Sin esta guarda, la exhaustividad
  // dependería de que nadie mande las dos cosas a la vez.
  if (data.productId) return null;

  const orionCode = data.manual?.orionCode;
  if (!orionCode) return null;
  // Después del rollback, nunca dentro de la transacción abortada: ahí
  // PostgreSQL responde 25P02 y taparía el conflicto real.
  //
  // Por número de Orión, no por grafía exacta: si el alta canoniza a `A31972`
  // y el catálogo todavía tiene `31972`, el índice único no choca y sin esta
  // búsqueda nacería un duplicado.
  const sharing = await findProductsSharingOrionIdentity(orionCode);
  const holder = sharing[0];
  return holder ? { id: holder.id, name: holder.name } : null;
}

async function holderOfManualNormalizedName(
  data: RegisterPendingInput,
): Promise<Pick<Product, "id" | "name" | "code" | "orionCode" | "unit"> | null> {
  if (data.productId || !data.manual) return null;
  return prisma.product.findUnique({
    where: {
      provisionalNormalizedName: normalizeMissingReportName(data.manual.name),
    },
    select: { id: true, name: true, code: true, orionCode: true, unit: true },
  });
}

/**
 * Detecta P2002 por estructura, no por `instanceof`: Next puede cargar Prisma
 * desde otra copia. Si otro unique produjo el error no habrá ganador por esta
 * clave y el catch lo relanza, evitando convertirlo en replay.
 */
function isIdempotencyConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

function requestFingerprint(data: RegisterPendingInput): string {
  return JSON.stringify({
    productId: data.productId ?? null,
    manual: data.manual
      ? {
          name: data.manual.name.trim(),
          unit: data.manual.unit.trim(),
          // El código forma parte de QUÉ se pidió crear: sin él, reintentar la
          // misma alta con OTRO código pasaría por réplica del intento anterior
          // y devolvería el producto viejo como si nada hubiera cambiado.
          //
          // Se agrega SOLO cuando viene, igual que los campos de aplazamiento
          // en 1c. Emitirlo siempre —aunque fuera `null`— cambiaría la huella
          // de todo pendiente manual ya guardado, y el primer reintento de uno
          // de ellos se leería como "misma clave, otros datos": un conflicto
          // inventado sobre un alta que nadie modificó.
          ...(data.manual.orionCode ? { orionCode: data.manual.orionCode } : {}),
        }
      : null,
    quantity: data.quantity,
    promisedAt: data.promisedAt.toISOString(),
    customerName: data.customerName?.trim() || null,
    customerPhone: data.customerPhone?.trim() || null,
    customerAddress: data.customerAddress?.trim() || null,
    note: data.note?.trim() || null,
    zone: data.zone?.trim() || null,
    totalAmount: data.totalAmount ?? null,
    paidAmount: data.paidAmount ?? 0,
    // Se emite SOLO cuando viene, igual que `orionCode` acá arriba. Emitirlo
    // siempre —aunque fuera `null`— cambiaría la huella de TODO pendiente ya
    // guardado, y el primer reintento de cualquiera de ellos se leería como
    // "misma clave, otros datos": un conflicto inventado sobre un alta que
    // nadie modificó.
    ...(data.paymentMethod ? { paymentMethod: data.paymentMethod } : {}),
    createdById: data.createdById ?? null,
    ...(data.identitySkippedReason
      ? {
          identitySkippedReason: data.identitySkippedReason,
          identitySkippedNote: data.identitySkippedNote?.trim() || null,
        }
      : {}),
  });
}

/**
 * Resultado equivalente para un pendiente que YA existía.
 *
 * `createdProduct` va en null a propósito aunque el intento original haya creado
 * un producto manual: ese hecho ya se auditó cuando ocurrió, y devolverlo otra
 * vez haría que la acción lo audite dos veces. Un replay no crea nada, así que
 * no tiene efectos nuevos que reportar.
 */
async function replayRegistration(
  pending: Pending,
  fingerprint: string,
): Promise<CreatePendingResult> {
  if (pending.requestFingerprint !== fingerprint) {
    throw new PendingIdempotencyPayloadConflictError();
  }
  const missingItem = await prisma.missingItem.findFirst({
    where: { originId: pending.id },
    orderBy: { createdAt: "asc" },
  });
  return {
    pending,
    missingItem,
    createdProduct: null,
    sellableStock: pending.inventoryReadyQuantity,
    missingQuantity: computeMissingQuantity(
      pending.quantity,
      pending.inventoryReadyQuantity,
    ),
    replayed: true,
  };
}

function createPendingRegistration(
  data: RegisterPendingInput,
  fingerprint: string,
  deps: RegisterPendingDependencies,
): Promise<CreatePendingResult> {
  return prisma.$transaction(async (tx) => {
    const writeAudit = deps.writeAudit ?? recordAuditInTransaction;
    // Resolver el producto: existente (catálogo) o creado al vuelo (manual).
    let productId = data.productId;
    let createdProduct: Product | null = null;
    if (!productId) {
      if (!data.manual) {
        throw new Error("registerPending: falta el producto (catálogo o manual)");
      }
      createdProduct = await createProduct(
        {
          code: generateManualProductCode(),
          name: data.manual.name,
          unit: data.manual.unit,
          minStock: 0,
          reorderQty: 0,
          needsReview: true,
          provisionalNormalizedName: normalizeMissingReportName(data.manual.name),
          // Tener código de Orion NO lo vuelve un producto curado: sigue
          // marcado para revisión como cualquier alta manual.
          orionCode: data.manual.orionCode ?? null,
          // Un producto CON código y sin estado sería un tercer estado que ni
          // PROVISIONAL_REVIEW ni CONFIRMED cubren, y la cola de revisión de
          // identidad se lee justamente por este campo.
          ...(data.manual.orionCode ? { skuStatus: "CONFIRMED" as const } : {}),
        },
        tx,
      );
      productId = createdProduct.id;

      if (data.manual.orionCode) {
        // Quién ató este código, cuándo y por qué camino. El mismo código
        // entrando por `linkOrionCodeAtCapture` deja este rastro; entrando por
        // el alta manual no dejaba ninguno, y el día que resulte equivocado no
        // habría a quién preguntarle. Va en la MISMA transacción: un vínculo
        // sin asiento no es un vínculo a medias, es un vínculo sin testigo.
        await writeAudit(tx, {
          action: AUDIT_ACTIONS.SKU_ORION_LINK,
          module: AUDIT_MODULES.PRODUCTOS,
          entity: "Product",
          entityId: createdProduct.id,
          // El producto NACE con el código: no hubo un estado anterior que
          // registrar, y por eso `before` va nulo en vez de inventado.
          before: { orionCode: null, identityVersion: null },
          after: {
            orionCode: createdProduct.orionCode,
            identityVersion: createdProduct.identityVersion,
          },
          context: { userId: data.createdById ?? null },
        });
      }
    }
    if (!productId) throw new Error("registerPending: producto no resuelto");

    // El pendiente se crea primero; recién después se calcula qué parte de lo
    // pedido ya está en la droguería. Ese cálculo NO mueve el stock físico.
    const pending = await createPending(
      {
        productId, quantity: data.quantity, promisedAt: data.promisedAt,
        customerName: data.customerName, customerPhone: data.customerPhone,
        customerAddress: data.customerAddress, note: data.note, zone: data.zone,
        manualSellerName: data.manualSellerName,
        totalAmount: data.totalAmount, paidAmount: data.paidAmount,
        paymentMethod: data.paymentMethod,
        createdById: data.createdById ?? null,
        idempotencyKey: data.idempotencyKey,
        requestFingerprint: fingerprint,
        identitySkippedReason: data.identitySkippedReason,
        identitySkippedNote: data.identitySkippedNote,
        requestedLaboratoryId: data.requestedLaboratoryId,
      }, tx,
    );
    if (data.identitySkippedReason) {
      await writeAudit(tx, {
        action: AUDIT_ACTIONS.PENDING_IDENTITY_DEFERRED,
        module: AUDIT_MODULES.PENDIENTES,
        entity: "Pending",
        entityId: pending.id,
        after: { productId, reason: data.identitySkippedReason },
        context: { userId: data.createdById ?? null },
      });
    }
    // Confirmación explícita de bodega: todo pendiente nuevo nace ESPERANDO.
    //
    // La cantidad de un lote local NO autoriza facturar: el ledger de la app
    // puede divergir del movimiento físico/Orión, y un lote histórico sin
    // entrada que lo respalde dejaba al pendiente "listo" a los segundos de
    // nacer. Por eso el alta no reclama `product_batches`, no reserva, no
    // cambia la disponibilidad y no encola `pending.availability.*`. Solo una
    // entrada/confirmación real de bodega (asignación por el riel) lo habilita.
    //
    // El riel pide TODO lo pedido: es el único vínculo entre este pendiente y
    // la entrada que lo va a cubrir. `inventoryReadyQuantity`,
    // `reservedInventoryQuantity` y `availabilityStatus` quedan en los valores
    // por defecto del alta (0, 0, ESPERANDO).
    const inventoryReadyQuantity = 0;
    const missingQuantity = computeMissingQuantity(data.quantity, inventoryReadyQuantity);
    let missingItem: MissingItem | null = null;
    if (missingQuantity > 0) {
      missingItem = await createMissingItem(
        {
          productId,
          quantity: missingQuantity,
          originId: pending.id,
          createdById: data.createdById ?? null,
        },
        tx,
      );
    }

    return {
      pending,
      missingItem,
      createdProduct,
      sellableStock: inventoryReadyQuantity,
      missingQuantity,
      replayed: false,
    };
  });
}

// --------------------------------------------------------------------------
// Ciclo de vida de entrega (Slice A): entregas parciales + cancelación.
//
// IMPORTANTE — LÍMITE DE DOMINIO: entregar un pendiente NUNCA toca
// `MissingItem` (eso es exclusivamente stock de estantería) ni descuenta stock
// (decisión ya tomada, ver cabecera del archivo). Estas funciones solo
// gestionan el compromiso con el cliente.
// --------------------------------------------------------------------------

export type DeliverPendingInput = {
  id: string;
  quantity: number;
  deliveredById: string;
  canManageAll?: boolean;
  // Idempotencia (Slice de entrega). Ver el bloque de replay dentro de
  // `deliverPending` para el porqué de una sola lectura acá.
  idempotencyKey?: string | null;
};

export type DeliverPendingResult = {
  pending: {
    id: string;
    status: PendingStatus;
    deliveredQuantity: number;
    completedAt: Date | null;
  } | null;
  rejection: DeliveryRejection | null;
  // true SOLO en el replay de un intento duplicado (misma idempotencyKey).
  // Ausente en cualquier otro camino, igual que `CreatePendingResult.replayed`.
  replayed?: boolean;
};

// Se lanza cuando el compare-and-set no escribe ninguna fila. Con el lock de
// fila tomado esto es inalcanzable: existe para que una regresión (un llamador
// que se saltee `lockPendingForUpdate`) aborte la transacción en vez de
// corromper el estado en silencio.
class PendingConcurrentModificationError extends Error {
  constructor(id: string) {
    super(`Pending ${id} changed concurrently; transaction rolled back`);
    this.name = "PendingConcurrentModificationError";
  }
}

/**
 * Registra una entrega (parcial o total) sobre un pendiente.
 *
 * CONCURRENCIA: `lockPendingForUpdate` toma un lock de fila (SELECT ... FOR
 * UPDATE) al entrar en la transacción. Dos operadores que entreguen el mismo
 * pendiente en simultáneo se serializan ahí: el segundo espera, relee el
 * `deliveredQuantity` ya confirmado por el primero y su entrega se rechaza con
 * EXCEEDS_REMAINING en vez de sobre-entregar. El compare-and-set del update
 * final es una guarda extra de invariante.
 *
 * Rechazos de negocio (ya entregado, cancelado, cantidad inválida o mayor a lo
 * que resta) NO lanzan: se devuelven para que la Server Action los traduzca a
 * un mensaje. Solo se lanza si el pendiente no existe o si el CAS no escribe.
 */
export async function deliverPending(
  input: DeliverPendingInput,
  now: Date = new Date(),
): Promise<DeliverPendingResult> {
  return prisma.$transaction(async (tx) => {
    // Global lock order: product → reservation batches → pending → reservations.
    // Reception follows the same product/batch-before-pending order, so delivery
    // can consume physical stock without forming a deadlock cycle with an entry.
    const productId = await readPendingProductId(tx, input.id);
    if (!productId) throw new Error("Pending not found");
    await lockProductForPendingReference(tx, productId);
    await lockReservationBatchesForPending(tx, input.id);

    const current = await lockPendingForUpdate(tx, input.id);
    if (!current) {
      throw new Error("Pending not found");
    }
    if (current.productId !== productId) {
      throw new PendingConcurrentModificationError(current.id);
    }

    // Reintento del MISMO intento (doble tap, reenvío tras un timeout): con la
    // clave que ya escribió una entrega, esto es un éxito ya ocurrido, no una
    // entrega nueva. Se responde con el estado actual sin volver a escribir.
    //
    // UNA sola lectura alcanza acá — a diferencia de `registerPending`, que
    // necesita dos (antes de escribir, y de nuevo si pierde la carrera contra
    // el índice único) — porque el `lockPendingForUpdate` de arriba ya
    // serializó a TODOS los que entregan este pendiente antes de esta
    // lectura: no queda ninguna carrera que perder entre leer "no existe
    // todavía" y escribir. El índice único de la columna queda como red
    // igual, por si un llamador futuro se saltea el lock — mismo espíritu que
    // `PendingConcurrentModificationError` más abajo.
    if (input.idempotencyKey) {
      const replayedDelivery = await findPendingDeliveryByIdempotencyKey(
        tx,
        input.idempotencyKey,
      );
      if (replayedDelivery) {
        return {
          pending: {
            id: current.id,
            status: current.status,
            deliveredQuantity: current.deliveredQuantity,
            // La fila bloqueada (`PendingForDelivery`) no trae `completedAt`;
            // inventar un valor acá sería peor que omitirlo.
            completedAt: null,
          },
          rejection: null,
          replayed: true,
        };
      }
    }

    if (!input.canManageAll && current.createdById !== input.deliveredById) {
      return { pending: null, rejection: "NOT_OWNER" };
    }
    // El techo FÍSICO, leído bajo el mismo lock que el pendiente. Va antes de
    // validar porque la regla lo necesita: sin este dato, el único techo era el
    // compromiso comercial, y por ahí salieron cinco unidades que nunca
    // entraron al inventario.
    const reservedQuantity = await lockReservedQuantityForPending(tx, current.id);

    const rejection = validateDelivery({
      status: current.status,
      quantity: current.quantity,
      deliveredQuantity: current.deliveredQuantity,
      cancelledQuantity: current.cancelledQuantity,
      deliverQuantity: input.quantity,
      invoicedQuantity: current.invoicedQuantity,
      customerStatus: current.customerStatus,
      reservedQuantity,
    });
    if (rejection) {
      return { pending: null, rejection };
    }

    await createPendingDelivery(tx, {
      pendingId: current.id,
      quantity: input.quantity,
      deliveredById: input.deliveredById,
      idempotencyKey: input.idempotencyKey ?? null,
    });
    await consumePendingReservations(tx, current.id, input.quantity);

    const deliveredQuantity = current.deliveredQuantity + input.quantity;
    const status = nextPendingStatus(current.quantity, deliveredQuantity);
    // `completedAt` solo se completa en la transición a ENTREGADO: un
    // pendiente ya ENTREGADO fue rechazado arriba, así que llegar acá con
    // status ENTREGADO significa que la transición ocurre recién ahora.
    const completedAt = status === "ENTREGADO" ? now : null;

    const written = await updatePendingAfterDelivery(tx, {
      id: current.id,
      expectedStatus: current.status,
      expectedDeliveredQuantity: current.deliveredQuantity,
      deliveredQuantity,
      // From the live ledger read under lock, never from the stored counter:
      // a stale counter must not be carried forward.
      reservedInventoryQuantity: reservedQuantity - input.quantity,
      status,
      completedAt,
    });
    // Rollback: la fila de `PendingDelivery` creada arriba se revierte con la
    // transacción, así que el historial de entregas nunca queda inconsistente.
    if (written !== 1) {
      throw new PendingConcurrentModificationError(current.id);
    }
    await tx.pending.update({ where: { id: current.id }, data: { customerStatus: status === "ENTREGADO" ? "ENTREGADO" : "FACTURADO" } });

    // ENTREGAR TAMBIÉN CIERRA EL RIEL, igual que cancelar.
    //
    // El pedido y su `MissingItem` son dos filas que mueren por caminos
    // distintos. `cancelPendingCommitment` y el cierre parcial ya cancelaban el
    // riel en su misma transacción; la entrega no, y ese hueco dejaba faltantes
    // abiertos para siempre: al 2026-09-07, 13 de los 16 que contaba el chip de
    // abastecimiento colgaban de pedidos ya ENTREGADOS.
    //
    // No es solo un número feo. Esos rieles siguen siendo candidatos del cierre
    // FIFO (`registerInventoryEntry` los busca por producto y antigüedad), así
    // que la próxima entrada de ese producto le reserva stock a un pedido que ya
    // se entregó: mercadería que está en el estante y nadie puede vender.
    //
    // Solo en la transición a ENTREGADO. Una entrega PARCIAL deja al cliente
    // esperando el resto, y ahí el riel es exactamente lo que hay que conservar.
    if (status === "ENTREGADO") {
      await tx.missingItem.updateMany({
        where: { originId: current.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
        data: { status: "CANCELADO" },
      });
    }

    return {
      pending: { id: current.id, status, deliveredQuantity, completedAt },
      rejection: null,
    };
  });
}

export type CancelPendingInput = {
  id: string;
  cancelledById: string;
  reason?: string;
  canManageAll?: boolean;
};

export type CancelPendingResult = {
  pending: {
    id: string;
    status: PendingStatus;
    cancelledAt: Date | null;
  } | null;
  rejection: "ALREADY_DELIVERED" | "ALREADY_CANCELLED" | "NOT_OWNER" | null;
};

/**
 * Cancela el compromiso de un pendiente. Un pendiente ya ENTREGADO no puede
 * cancelarse retroactivamente (`ALREADY_DELIVERED`); uno ya CANCELADO no se
 * vuelve a cancelar (`ALREADY_CANCELLED`). Ambos casos son rechazos de
 * negocio, no errores: solo se lanza si el pendiente no existe o si el CAS no
 * escribe.
 *
 * CONCURRENCIA: toma el MISMO lock de fila que `deliverPending`, así que ambos
 * flujos se serializan sobre el pendiente. Si una entrega concurrente lo
 * completó, esta transacción espera, relee ENTREGADO y devuelve
 * `ALREADY_DELIVERED` en vez de pisar la entrega.
 */
export async function cancelPendingCommitment(
  input: CancelPendingInput,
  now: Date = new Date(),
): Promise<CancelPendingResult> {
  return prisma.$transaction(async (tx) => {
    const current = await lockPendingForUpdate(tx, input.id);
    if (!current) {
      throw new Error("Pending not found");
    }
    if (!input.canManageAll && current.createdById !== input.cancelledById) {
      return { pending: null, rejection: "NOT_OWNER" };
    }

    const rejection = validateCancellation(current.status);
    if (rejection) {
      return { pending: null, rejection };
    }

    const written = await cancelPending(tx, {
      id: current.id,
      expectedStatus: current.status,
      cancelledById: input.cancelledById,
      cancelledAt: now,
      cancelReason: input.reason,
    });
    if (written !== 1) {
      throw new PendingConcurrentModificationError(current.id);
    }
    await releasePendingReservations(tx, current.id);
    await tx.missingItem.updateMany({
      where: { originId: current.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
      data: { status: "CANCELADO" },
    });
    await tx.pending.update({
      where: { id: current.id },
      data: {
        customerStatus: "CANCELADO",
        inventoryReadyQuantity: current.deliveredQuantity,
        reservedInventoryQuantity: 0,
      },
    });

    return {
      pending: { id: current.id, status: "CANCELADO", cancelledAt: now },
      rejection: null,
    };
  });
}

// --------------------------------------------------------------------------
// Cerrar un pendiente con lo que efectivamente se entregó.
//
// Cuando llega solo una parte, el vendedor despacha eso y le pregunta al
// cliente. A veces el cliente espera el resto —y el pendiente sigue abierto,
// que es el comportamiento de siempre—. Otras veces dice que ya no lo quiere,
// o pide juntarlo con otro pedido. Sin esta salida ese pendiente quedaba
// abierto para siempre, ensuciando la cola de todos con algo que ya se resolvió
// en el mostrador.
//
// No es una cancelación: hubo entrega. Desde T2.2b el cierre parcial tiene su
// propio estado terminal CLOSED_PARTIAL: `cancelledQuantity` registra lo que
// el cliente ya no espera (la ecuación `entregado + cancelado = pedido` cierra),
// y `customerStatus` conserva el ENTREGADO para el eje de relación comercial.
// --------------------------------------------------------------------------
export type WaitlistDecision = "espera" | "va_con_pedido" | "cerrar";

export type ResolveWaitlistDecisionInput = {
  id: string;
  decision: WaitlistDecision;
  actorId: string;
  canManageAll?: boolean;
};

export type ResolveWaitlistDecisionRejection =
  | "NOT_OWNER"
  | "NOT_WAITING"
  | "NOTHING_PENDING"
  | "ALREADY_DECIDED"
  | "NOT_PARTIAL";

// Las dos respuestas que el vendedor trae del mostrador, con las palabras que
// ya usan en su tabla: "cliente espera" y "va con pedido" son NOTAS que el
// vendedor deja, no estados nuevos del sistema. Se registran igual que siempre.
// "Restantes" solo cuando de verdad quedó un resto: si no se entregó nada, lo
// que el cliente espera es el pedido entero y hablar de un resto lo desmiente.
const DECISION_NOTE: Record<
  Exclude<WaitlistDecision, "cerrar">,
  (remaining: number, delivered: boolean) => string
> = {
  espera: (remaining, delivered) =>
    delivered ? `Cliente espera los ${remaining} restantes` : `Cliente espera los ${remaining}`,
  va_con_pedido: (remaining, delivered) =>
    delivered
      ? `Los ${remaining} restantes van con otro pedido`
      : `Los ${remaining} van con otro pedido`,
};

/**
 * Registra qué hace el cliente con lo que todavía no tiene.
 *
 * El vendedor le pregunta y trae una de tres respuestas, las tres ya existentes
 * en la operación:
 *
 *   espera         → el cliente lo aguarda; el pendiente sigue abierto
 *   va_con_pedido  → se le junta con otro pedido; el pendiente sigue abierto
 *   cerrar         → el cliente no lo espera; se cierra con lo entregado
 *
 * Las dos primeras solo dejan la nota: el pendiente sigue vivo, su necesidad de
 * compra también, y su cliente pasa a estar EN LISTA DE ESPERA. El pendiente no
 * se mueve ni cambia de estado: la lista de espera es una vista filtrada sobre
 * estas mismas filas, no una cola aparte. La tercera cierra, y ahí sí lo que el
 * cliente ya no espera deja de ser algo que comprar.
 */
export async function resolveWaitlistDecision(
  input: ResolveWaitlistDecisionInput,
  now: Date = new Date(),
): Promise<ResolveWaitlistDecisionRejection | null> {
  return prisma.$transaction(async (tx) => {
    const current = await lockPendingForUpdate(tx, input.id);
    if (!current) throw new Error("Pending not found");
    if (!input.canManageAll && current.createdById !== input.actorId) return "NOT_OWNER";

    // La respuesta se registra sobre CUALQUIER pendiente abierto que todavía
    // deba algo. Antes esto exigía PARCIAL, y esa guarda era demasiado ancha:
    // el razonamiento que la justificaba —"sin ninguna entrega no hay resto que
    // decidir"— vale solo para CERRAR. Que un cliente acepte esperar es una
    // conversación de mostrador que ocurre igual, y sobre todo ocurre cuando no
    // llegó NADA, que es el caso más común de toda la operación.
    if (!acceptsWaitlistDecision(current.status)) return "NOT_WAITING";

    const remaining = Math.max(current.quantity - current.deliveredQuantity, 0);
    if (remaining === 0) return "NOTHING_PENDING";

    // Se responde UNA sola vez. La lista deja de ofrecer el gesto en cuanto hay
    // respuesta, pero una guarda de pantalla no es una guarda: dos pestañas
    // abiertas o un doble envío pisaban la respuesta anterior y dejaban la nota
    // duplicada. El FOR UPDATE de arriba es lo que hace confiable esta lectura.
    if (current.waitlistDecision) return "ALREADY_DECIDED";

    // Cerrar con lo entregado SÍ exige que se haya entregado algo: cerrar un
    // pendiente del que no salió nada es una cancelación, con su propio flujo y
    // su propio motivo. Por eso esta guarda sobrevive, acotada a su decisión.
    if (input.decision === "cerrar" && current.status !== "PARCIAL") return "NOT_PARTIAL";

    if (input.decision !== "cerrar") {
      const note = DECISION_NOTE[input.decision](remaining, current.deliveredQuantity > 0);
      const existing = await tx.pending.findUnique({
        where: { id: current.id },
        select: { note: true },
      });
      await tx.pending.update({
        where: { id: current.id },
        data: {
          note: existing?.note ? `${existing.note} · ${note}` : note,
          // Se guarda la decisión, no solo su nota. Sin esto la fila no sabía
          // que ya se había respondido y volvía a preguntar para siempre.
          waitlistDecision: input.decision === "espera" ? "ESPERA" : "VA_CON_PEDIDO",
          waitlistDecisionAt: now,
        },
      });
      return null;
    }

    const { count } = await tx.pending.updateMany({
      where: { id: current.id, status: "PARCIAL" },
      data: {
        // T2.2b: el cierre parcial ya no se disfraza de ENTREGADO. `remaining`
        // ES la cantidad que el cliente no espera; se registra como cancelada
        // para que la ecuación entregado + cancelado = pedido cierre siempre.
        status: "CLOSED_PARTIAL",
        customerStatus: "ENTREGADO",
        cancelledQuantity: remaining,
        inventoryReadyQuantity: current.deliveredQuantity,
        reservedInventoryQuantity: 0,
        completedAt: now,
        cancelReason: `Cerrado sin los ${remaining} restantes: el cliente no los espera`,
      },
    });
    if (count !== 1) throw new PendingConcurrentModificationError(current.id);

    await releasePendingReservations(tx, current.id);
    await tx.missingItem.updateMany({
      where: { originId: current.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
      data: { status: "CANCELADO" },
    });

    return null;
  });
}

export type CustomerLifecycleInput = { id: string; actorId: string; canManageAll?: boolean; quantity?: number };
export type CustomerLifecycleRejection = "NOT_OWNER" | "NOT_AVAILABLE" | "NOT_CONTACTABLE" | "NOT_CONTACTED" | "NOT_INVOICED" | "ALREADY_TERMINAL";

async function lockOwnedPending(tx: Parameters<typeof lockPendingForUpdate>[0], input: CustomerLifecycleInput) {
  const pending = await lockPendingForUpdate(tx, input.id);
  if (!pending) throw new Error("Pending not found");
  if (!input.canManageAll && pending.createdById !== input.actorId) return null;
  return pending;
}

export async function contactPending(input: CustomerLifecycleInput, now = new Date()): Promise<CustomerLifecycleRejection | null> {
  return prisma.$transaction(async (tx) => {
    const pending = await lockOwnedPending(tx, input);
    if (!pending) return "NOT_OWNER";
    if (pending.customerStatus === "ENTREGADO" || pending.customerStatus === "CANCELADO") return "ALREADY_TERMINAL";
    if (pending.customerStatus !== "POR_CONTACTAR") return "NOT_CONTACTABLE";
    if (pending.inventoryReadyQuantity <= 0) return "NOT_AVAILABLE";
    await tx.pending.update({ where: { id: pending.id }, data: { customerStatus: "CONTACTADO", contactedAt: now, contactedById: input.actorId } });
    return null;
  });
}

export type InvoicePendingInput = {
  id: string;
  actorId: string;
  /**
   * Sobre qué pendientes puede facturar este actor. Se deriva UNA vez, en
   * `invoiceScopeFor`, y llega acá explícito. Antes viajaba como
   * `canManageAll?: boolean`, un booleano cuyo significado cambiaba según el
   * rol que lo mandaba: no distinguía "no tiene autoridad" de "tiene autoridad
   * acotada a lo suyo", así que un rol sin permiso de facturar y un vendedor
   * sobre un pendiente ajeno producían exactamente el mismo `false`.
   */
  scope: PendingActionScope;
  quantity?: number;
  /**
   * Token de concurrencia: el `invoicedQuantity` que la persona VIO al decidir.
   * Si bajo el lock ya no coincide, el intento es viejo —un doble clic, un
   * reintento, otra pestaña— y se rechaza sin escribir. Así el mismo intento
   * factura una sola vez. NO es autorización: el alcance sigue decidiendo solo.
   */
  expectedInvoicedQuantity: number;
  /**
   * U5 — la excepción: facturar por encima del stock facturable. Solo cuenta
   * cuando la cantidad EXCEDE ese stock; hasta ahí la factura es normal aunque
   * la marca venga puesta.
   */
  allowWithoutStock?: boolean;
};

export type InvoicePendingRejection =
  | "NOT_AUTHORIZED"
  | "NOT_OWNER"
  | "ALREADY_TERMINAL"
  | "INVALID_QUANTITY"
  | "NO_STOCK"
  | "STALE";

/**
 * Cómo quedó facturado. La acción lo necesita para no auditar dos veces: la
 * factura sin stock ya dejó su asiento adentro de la transacción.
 */
export type InvoicePendingSuccess = { mode: "NORMAL" | "WITHOUT_STOCK" };

export type InvoicePendingDependencies = {
  writeAudit?: TransactionalAuditWriter;
};

/**
 * Facturarle al cliente lo que ya llegó de su pendiente.
 *
 * STOCK. Hasta el 2026-10-04 esto no miraba disponibilidad: la migración
 * `20260731010000_invoice_before_arrival` había sacado a propósito el CHECK
 * `invoicedQuantity <= inventoryReadyQuantity` con el argumento de que factura
 * la persona mirando su caja y el software se entera después. En la práctica el
 * resultado fue el opuesto: gerencia veía el botón "Facturar" en pendientes sin
 * una sola unidad en bodega, y la pantalla no distinguía un pedido listo de uno
 * que todavía nadie había recibido. La regla vuelve, y vuelve acá —en el
 * service, adentro de la transacción— porque es la única capa que ven por igual
 * la pantalla, la Server Action invocada directo y cualquier futuro cliente.
 *
 * CUÁNTO SE PUEDE FACTURAR. El techo es el menor de dos números, y hay que
 * respetar los DOS:
 *
 *   - lo que el cliente todavía no tiene facturado  (`quantity - invoicedQuantity`)
 *   - lo que llegó y todavía no se facturó          (`inventoryReadyQuantity - invoicedQuantity`)
 *
 * `inventoryReadyQuantity` es la cantidad canónica de stock facturable: es lo
 * que la recepción de mercadería reserva PARA ESTE PENDIENTE
 * (`inventory-entry.service.ts`), no el inventario global del producto. Usar el
 * inventario del catálogo dejaría que dos pendientes del mismo producto
 * facturaran las mismas unidades.
 *
 * CONCURRENCIA. `lockOwnedPending` hace `SELECT ... FOR UPDATE` sobre la fila,
 * así que dos facturas simultáneas sobre el mismo pendiente se serializan: la
 * segunda lee el `invoicedQuantity` que dejó la primera y se rechaza sola si ya
 * no queda stock. Sin ese lock, las dos leerían el mismo cero y facturarían el
 * doble de lo que llegó.
 *
 * TOKEN (U5). Además del lock, cada intento trae `expectedInvoicedQuantity`:
 * lo facturado que vio la persona. Se compara bajo el lock, después de las
 * reglas de alcance y de estado terminal y antes de mirar cantidades. Si no
 * coincide, `STALE` sin escribir nada: el lock serializa, el token evita que el
 * segundo intento —ya serializado— vuelva a facturar sobre lo que dejó el
 * primero.
 *
 * EXCEPCIÓN SIN STOCK (U5). Con `allowWithoutStock`, la parte que excede el
 * stock facturable se factura igual, hasta el saldo del cliente. Es la MISMA
 * escritura de cuatro campos que una factura normal: no crea stock, no reserva
 * ni toca lotes, y por eso tampoco habilita la entrega (`deliverPending` sigue
 * exigiendo reservas reales). Deja su propio asiento de auditoría ADENTRO de la
 * transacción: una excepción sin testigo no puede quedar.
 */
export async function invoicePending(
  input: InvoicePendingInput,
  now = new Date(),
  deps: InvoicePendingDependencies = {},
): Promise<InvoicePendingRejection | InvoicePendingSuccess> {
  // El rol que no factura se rechaza antes de tocar la base: no hay fila que
  // mirar ni lock que tomar si la autoridad no existe.
  if (input.scope === "none") return "NOT_AUTHORIZED";

  return prisma.$transaction(
    async (tx): Promise<InvoicePendingRejection | InvoicePendingSuccess> => {
      const writeAudit = deps.writeAudit ?? recordAuditInTransaction;
      const pending = await lockPendingForUpdate(tx, input.id);
      if (!pending) throw new Error("Pending not found");
      if (input.scope === "own" && pending.createdById !== input.actorId) {
        return "NOT_OWNER";
      }
      if (pending.customerStatus === "ENTREGADO" || pending.customerStatus === "CANCELADO") {
        return "ALREADY_TERMINAL";
      }

      // Lo que la persona vio ya no es lo que hay: otro intento facturó
      // primero. Nada de lo que sigue puede decidirse sobre un dato viejo.
      if (pending.invoicedQuantity !== input.expectedInvoicedQuantity) return "STALE";

      const pendingToInvoice = Math.max(pending.quantity - pending.invoicedQuantity, 0);
      const liveReservedQuantity = await liveReservedQuantityForPending(tx, pending.id);
      const invoicedNotDelivered = Math.max(
        pending.invoicedQuantity - pending.deliveredQuantity,
        0,
      );
      const stockToInvoice = Math.max(
        liveReservedQuantity - invoicedNotDelivered,
        0,
      );

      // Sin mercadería cargada no hay nada que facturar, y decirlo con su propio
      // código evita que la pantalla muestre "revisá la cantidad" cuando la
      // cantidad estaba bien y lo que falta es el stock. Salvo la excepción
      // pedida explícitamente.
      if (stockToInvoice <= 0 && !input.allowWithoutStock) return "NO_STOCK";

      // Sin cantidad explícita se factura todo lo facturable, que es el menor de
      // los dos techos y no "todo lo que el cliente pidió".
      const quantity = input.quantity ?? Math.min(pendingToInvoice, stockToInvoice);
      if (!Number.isInteger(quantity) || quantity <= 0 || quantity > pendingToInvoice) {
        return "INVALID_QUANTITY";
      }

      // Hasta el stock facturable es una factura NORMAL, venga o no la marca.
      // Por encima, solo con la marca.
      const withoutStock = quantity > stockToInvoice;
      if (withoutStock && !input.allowWithoutStock) return "NO_STOCK";

      const invoicedQuantity = pending.invoicedQuantity + quantity;
      await tx.pending.update({
        where: { id: pending.id },
        data: {
          customerStatus: "FACTURADO",
          invoicedQuantity,
          invoicedAt: now,
          invoicedById: input.actorId,
        },
      });

      if (!withoutStock) return { mode: "NORMAL" };

      // Mismo cliente de transacción: si este asiento no se puede escribir, la
      // factura se revierte con él.
      await writeAudit(tx, {
        action: AUDIT_ACTIONS.PENDING_INVOICED_WITHOUT_STOCK,
        module: AUDIT_MODULES.PENDIENTES,
        entity: "Pending",
        entityId: pending.id,
        result: "SUCCESS",
        after: {
          invoicedQuantity: quantity,
          stockAtInvoice: stockToInvoice,
          totalInvoicedQuantity: invoicedQuantity,
          customerStatus: "FACTURADO",
        },
        context: { userId: input.actorId },
      });
      return { mode: "WITHOUT_STOCK" };
    },
  );
}

// --------------------------------------------------------------------------
// Estado de gestión (Mejora 2): gerencia/compras comunica en qué punto está la
// búsqueda del producto. NO toca stock ni el ciclo de entrega.
// --------------------------------------------------------------------------

export type SetPendingManagementStatusInput = {
  id: string;
  status: ManagementStatus;
  expectedStatus?: ManagementStatus | "POR_PEDIR" | "PENDIENTE";
};

export type SetPendingManagementStatusResult = {
  pending: { id: string; status: ManagementStatus } | null;
  // El pendiente no existe o ya no admite gestión (entró a entrega o es
  // terminal). No es un error: la Server Action lo traduce a un mensaje.
  rejection: "NOT_ELIGIBLE" | null;
};

/**
 * Fija un estado de gestión sobre un pendiente abierto. Compare-and-set atómico
 * contra los estados elegibles (`updatePendingManagementStatus`): si el
 * pendiente ya no es elegible (no existe, PARCIAL/ENTREGADO/CANCELADO), devuelve
 * NOT_ELIGIBLE en vez de pisar el estado. AGOTADO NO cancela el pendiente: la
 * cancelación la hace el vendedor por el flujo de siempre.
 */
export async function setPendingManagementStatus(
  input: SetPendingManagementStatusInput,
): Promise<SetPendingManagementStatusResult> {
  const written = await updatePendingManagementStatus({
    id: input.id,
    purchaseStatus: input.status,
    expectedPurchaseStatus: input.expectedStatus === "PENDIENTE" ? "POR_PEDIR" : input.expectedStatus,
  });

  if (written !== 1) {
    return { pending: null, rejection: "NOT_ELIGIBLE" };
  }

  return { pending: { id: input.id, status: input.status }, rejection: null };
}

// --------------------------------------------------------------------------
// Dejar la observación de gerencia sobre un pendiente.
//
// Tres cosas que esta función decide y que la capa de arriba no debe repetir:
//
//   1. Guardar EXACTAMENTE el mismo texto no es un cambio. No escribe, no sube
//      la versión y no despierta al vendedor. Sin esto, abrir la observación y
//      cerrarla sin tocar nada generaría un aviso de una novedad que no existe.
//   2. La versión es el testigo del compare-and-set. Si otro gerente escribió
//      mientras esta pantalla miraba, el guardado se rechaza en vez de pisar lo
//      que el otro dejó.
//   3. Vaciar es una operación normal, no un caso aparte: el texto normalizado
//      queda en `null` y la versión sube igual. El aviso no queda huérfano
//      porque se deriva de que HAYA texto, no de la versión sola.
// --------------------------------------------------------------------------
export type SetPendingObservationInput = {
  id: string;
  /** Texto crudo del formulario. Se normaliza acá, una sola vez. */
  observation: string | null;
  /** La versión que la pantalla tenía a la vista. */
  expectedVersion: number;
  actorId: string;
};

export type SetPendingObservationRejection = "NOT_FOUND" | "STALE" | "TOO_LONG";

export type SetPendingObservationResult = {
  rejection: SetPendingObservationRejection | null;
  /** `false` cuando el texto era idéntico: no hubo escritura ni versión nueva. */
  changed: boolean;
  version: number;
};

export async function setPendingObservation(
  input: SetPendingObservationInput,
  now: Date = new Date(),
): Promise<SetPendingObservationResult> {
  const next = normalizeManagementObservation(input.observation);
  if (isManagementObservationTooLong(next)) {
    return { rejection: "TOO_LONG", changed: false, version: input.expectedVersion };
  }

  const current = await findPendingObservation(input.id);
  if (!current) {
    return { rejection: "NOT_FOUND", changed: false, version: input.expectedVersion };
  }
  if (current.managementObservationVersion !== input.expectedVersion) {
    return {
      rejection: "STALE",
      changed: false,
      version: current.managementObservationVersion,
    };
  }
  if (!isManagementObservationChanged(current.managementObservation, next)) {
    return { rejection: null, changed: false, version: current.managementObservationVersion };
  }

  const written = await setPendingManagementObservation({
    id: input.id,
    observation: next,
    expectedVersion: input.expectedVersion,
    authorId: input.actorId,
    at: now,
  });

  // Cero filas escritas después de haber leído la versión correcta significa
  // que alguien escribió entre la lectura y el UPDATE. Es el mismo rechazo.
  if (written !== 1) {
    return { rejection: "STALE", changed: false, version: input.expectedVersion };
  }

  return { rejection: null, changed: true, version: input.expectedVersion + 1 };
}

// --------------------------------------------------------------------------
// Depósito de compra: dónde se pidió el producto.
//
// Lo escriben gerencia o bodega sobre CUALQUIER pendiente abierto: es dato del
// pedido al proveedor, no una acción sobre el cliente, así que no hay recorte
// por dueño. Un pendiente cerrado ya no se toca, y guardar el mismo valor no
// escribe ni audita.
//
// El cambio y su auditoría (antes y después) van en la MISMA transacción: un
// depósito cambiado sin rastro no se puede explicar después. El texto llega ya
// validado por el schema (recortado, vacío = null, largo máximo); acá solo se
// decide sobre el estado del pendiente.
// --------------------------------------------------------------------------
export type SetPendingPurchaseDepositInput = {
  id: string;
  deposit: string | null;
  actorId: string;
  /** Quién y desde dónde, para el asiento. Sin esto queda solo el actor. */
  context?: AuditContext;
};

export type SetPendingPurchaseDepositRejection = "NOT_FOUND" | "CLOSED";

export type SetPendingPurchaseDepositResult = {
  rejection: SetPendingPurchaseDepositRejection | null;
  /** `false` cuando no hubo escritura: un rechazo o el mismo valor. */
  changed: boolean;
};

export async function setPendingPurchaseDeposit(
  input: SetPendingPurchaseDepositInput,
  deps: { writeAudit?: TransactionalAuditWriter } = {},
): Promise<SetPendingPurchaseDepositResult> {
  return prisma.$transaction(async (tx): Promise<SetPendingPurchaseDepositResult> => {
    const writeAudit = deps.writeAudit ?? recordAuditInTransaction;
    const current = await lockPendingPurchaseDeposit(tx, input.id);
    if (!current) return { rejection: "NOT_FOUND", changed: false };
    if (isClosedPendingStatus(current.status)) return { rejection: "CLOSED", changed: false };
    if (current.purchaseDeposit === input.deposit) return { rejection: null, changed: false };

    const written = await updatePendingPurchaseDeposit(tx, {
      id: input.id,
      deposit: input.deposit,
    });
    if (written !== 1) return { rejection: "CLOSED", changed: false };

    // Mismo cliente de transacción: si el asiento no se escribe, el cambio se
    // revierte con él.
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.PENDING_PURCHASE_DEPOSIT_UPDATED,
      module: AUDIT_MODULES.PENDIENTES,
      entity: "Pending",
      entityId: input.id,
      result: "SUCCESS",
      before: { purchaseDeposit: current.purchaseDeposit },
      after: { purchaseDeposit: input.deposit },
      context: input.context ?? { userId: input.actorId },
    });
    return { rejection: null, changed: true };
  });
}

// --------------------------------------------------------------------------
// Corregir los datos de un pendiente.
//
// Tres autoridades sobre la misma acción (gerencia, 2026-09-30):
//
//   `canManageAllPendings` → cualquier pendiente, todos los campos, sin límite.
//   `canEditAllPendings`   → cualquier pendiente, sin límite; sobre uno AJENO
//                            solo los datos operativos (corrección restringida).
//   ninguna de las dos     → solo el suyo y UNA SOLA VEZ. Hoy ningún rol cae
//                            acá, pero el camino se conserva.
//
// Corrección RESTRINGIDA = fila ajena y sin `canManageAllPendings`. Edita
// producto, cantidad, fecha, zona y nota. La identidad del cliente y los montos
// son de quien atendió al cliente o de gerencia —igual que el vendedor
// escrito—: el formulario ajeno no los manda, y si llegan igual la solicitud es
// inválida. El producto tampoco se
// cambia si ya hay algo facturado o entregado.
//
// Lo que no se toca por acá: el ciclo de vida. Un pendiente ya entregado o
// cancelado es historia, y corregir un dato no puede reabrirlo. Y la cantidad
// nunca puede quedar por debajo de lo ya facturado o entregado: eso no sería
// una corrección, sería dejar la fila mintiendo sobre lo que ya pasó.
//
// Toda corrección, de cualquier rol, trae el `updatedAt` que tenía la fila
// cuando se abrió el formulario. Si cambió, alguien más guardó en el medio y
// pisarlo sería perder su cambio sin que nadie lo vea.
// --------------------------------------------------------------------------

/** Identidad del cliente y montos: los campos que protege la corrección ajena. */
export type PendingProtectedValues = {
  customerName: string;
  customerPhone: string;
  customerAddress?: string;
  totalAmount?: number;
  paidAmount?: number;
  paymentMethod?: PendingPaymentMethod;
};

/**
 * Qué llegó de los campos protegidos. La acción no sabe todavía de quién es la
 * fila —eso se sabe bajo el lock—, así que no puede decidir si faltan o sobran:
 * solo dice si vinieron, y si vinieron bien.
 *
 *   absent  — ningún campo protegido en la solicitud.
 *   invalid — vino alguno, pero no pasa la validación.
 *   valid   — vinieron y son válidos.
 */
export type PendingProtectedInput =
  | { state: "absent" }
  | { state: "invalid" }
  | { state: "valid"; values: PendingProtectedValues };

export type UpdatePendingInput = {
  id: string;
  productId: string;
  quantity: number;
  promisedAt: Date;
  note?: string;
  manualSellerName?: string;
  zone?: string;
  protectedFields: PendingProtectedInput;
  /**
   * Si la clave `manualSellerName` vino en la solicitud, aunque vacía. La
   * corrección ajena no la renderiza: su presencia ahí es inválida.
   */
  manualSellerNameSent: boolean;
  /** `updatedAt` de la fila al abrir el formulario; null si no vino o no se entiende. */
  expectedUpdatedAt: Date | null;
  actorId: string;
  canManageAll: boolean;
  canEditAll: boolean;
  /**
   * Autoridad de compras (`canOrderMissingItems`), derivada del rol en el
   * servidor. Hoy solo la usa la contención de la corrección propia con
   * mercadería apartada (ver `updatePending`).
   */
  canOrder: boolean;
};

export type UpdatePendingRejection =
  | "NOT_OWNER"
  | "ALREADY_EDITED"
  | "ALREADY_CLOSED"
  | "BELOW_COMMITTED"
  /** Solicitud mal formada: campo protegido en una corrección ajena, identidad
   *  ausente en una completa, o testigo de concurrencia ausente. */
  | "INVALID_REQUEST"
  /** Datos protegidos presentes pero mal escritos en una corrección completa. */
  | "INVALID_DATA"
  | "PRODUCT_LOCKED"
  /** Corrección ajena que cambia el producto con abastecimiento en curso. */
  | "PRODUCT_LOCKED_SUPPLY"
  /** Corrección propia que cambia el producto con mercadería apartada, sin autoridad de compras. */
  | "PRODUCT_LOCKED_STOCK"
  | "STALE";

export type UpdatePendingResult = {
  rejection: UpdatePendingRejection | null;
  /** Estado previo, para que la auditoría pueda decir qué cambió. */
  before: PendingForEdit | null;
  /** Solo sin rechazo: si hubo escritura o la corrección no cambiaba nada. */
  outcome?: "UPDATED" | "UNCHANGED";
  /** Solo sin rechazo: si fue una corrección restringida (fila ajena). */
  restricted?: boolean;
  /** Motivo neutral de un `INVALID_REQUEST`, para la auditoría. */
  detail?: string;
};

function rejectUpdate(rejection: UpdatePendingRejection, detail?: string): UpdatePendingResult {
  return detail ? { rejection, before: null, detail } : { rejection, before: null };
}

function sameInstant(a: Date, b: Date): boolean {
  return a.getTime() === b.getTime();
}

// Comparación con los valores tal como se PERSISTIRÍAN (mismos `?? null` que
// `updatePendingDetails`), para que "sin cambios" signifique lo mismo que
// "el UPDATE no movería ninguna columna".
function operationalFieldsUnchanged(
  current: PendingForEdit,
  input: UpdatePendingInput,
): boolean {
  return (
    current.productId === input.productId &&
    current.quantity === input.quantity &&
    sameInstant(current.promisedAt, input.promisedAt) &&
    current.zone === (input.zone ?? null) &&
    current.note === (input.note ?? null)
  );
}

function allFieldsUnchanged(
  current: PendingForEdit,
  input: UpdatePendingInput,
  values: PendingProtectedValues,
): boolean {
  return (
    operationalFieldsUnchanged(current, input) &&
    current.manualSellerName === (input.manualSellerName ?? null) &&
    current.customerName === values.customerName &&
    current.customerPhone === values.customerPhone &&
    current.customerAddress === (values.customerAddress ?? null) &&
    current.totalAmount === (values.totalAmount ?? null) &&
    current.paidAmount === (values.paidAmount ?? 0) &&
    current.paymentMethod === (values.paymentMethod ?? null)
  );
}

// Faltante originado que ya salió a comprar o ya llegó: `MissingItemStatus`
// (la única columna de estado del faltante), más el FALTANTE con "OK gerencia"
// (`confirmedAt`), que también es una compra hecha. FALTANTE sin OK todavía no
// se pidió;
// RECIBIDO ya se cargó como stock, y ese stock lo cubre `inventoryReadyQuantity`;
// CANCELADO no compromete nada.
const SUPPLY_IN_PROGRESS_STATUSES: readonly MissingItemStatus[] = ["PEDIDO", "EN_BODEGA"];

/**
 * Si el pendiente ya tiene abastecimiento en curso: stock asignado
 * (`inventoryReadyQuantity`), gestión SOLICITADO, una reserva viva de lotes, o
 * un faltante originado pedido, en bodega o con OK gerencia. Corre con el pendiente bloqueado y lee los faltantes con
 * su propio FOR UPDATE, respetando el orden pendings → missing_items.
 */
async function hasSupplyInProgress(
  tx: Prisma.TransactionClient,
  current: PendingForEdit,
): Promise<boolean> {
  if (current.inventoryReadyQuantity > 0) return true;
  // Gerencia ya se lo pidió al proveedor (`PendingPurchaseStatus.SOLICITADO`):
  // es una compra hecha para ESTE producto aunque el faltante no lo diga.
  if (current.purchaseStatus === "SOLICITADO") return true;
  const missingItems = await lockOriginatedMissingItemStatuses(tx, current.id);
  const ordered = missingItems.some(
    (item) =>
      SUPPLY_IN_PROGRESS_STATUSES.includes(item.status) ||
      // "OK gerencia": FALTANTE confirmado = gerencia ya lo pidió. La vista
      // "ordered" de faltantes lo cuenta igual que un PEDIDO.
      (item.status === "FALTANTE" && item.confirmedAt !== null),
  );
  if (ordered) return true;
  return (await liveReservedQuantityForPending(tx, current.id)) > 0;
}

/**
 * Shrinks a pending's live reservations to at most `keep` units, releasing the
 * newest first. Delivery consumes reservations oldest first, so the units that
 * stay are the ones the next delivery would take anyway. Only the ledger moves:
 * a reservation never decremented its batch, so releasing never touches one.
 * Returns the units still reserved. Caller must hold the pending's reservation
 * batches and the pending.
 */
async function trimPendingReservations(
  tx: Prisma.TransactionClient,
  pendingId: string,
  keep: number,
): Promise<number> {
  const reservations =
    (await tx.pendingInventoryReservation.findMany({
      where: { pendingId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    })) ?? [];
  let live = reservations.reduce((total, reservation) => total + reservation.quantity, 0);
  for (const reservation of reservations) {
    if (live <= keep) break;
    const release = Math.min(reservation.quantity, live - keep);
    if (release === reservation.quantity) {
      await tx.pendingInventoryReservation.delete({ where: { id: reservation.id } });
    } else {
      await tx.pendingInventoryReservation.update({
        where: { id: reservation.id },
        data: { quantity: { decrement: release } },
      });
    }
    live -= release;
  }
  return live;
}

/**
 * Settles a pending after a quantity or product correction, WITHOUT acquiring
 * stock (explicit warehouse confirmation, S2): a correction is not a warehouse
 * event, so historical batch quantity never makes it available. What stays
 * ready is what was delivered plus the explicit reservations the correction
 * kept; everything else still owed is kept on exactly one open missing item,
 * the rail the next inventory entry allocates to. Delivered units already left
 * the shelf, so they count as ready but are never reserved or bought again.
 *
 * Only a decrease can make a pending newly available — from units an explicit
 * entry already reserved for it — and only then is the canonical notice
 * enqueued (same transaction, deduplicated by the state reached). An increase
 * or a product change never enqueues one.
 */
async function settleCorrectedPending(
  tx: Prisma.TransactionClient,
  input: {
    pendingId: string;
    productId: string;
    quantity: number;
    deliveredQuantity: number;
    keptReserved: number;
    ownerId: string | null;
    mayNotifyAvailability: boolean;
  },
): Promise<void> {
  const ready = input.deliveredQuantity + input.keptReserved;
  const availabilityStatus =
    ready === 0 ? "ESPERANDO" : ready >= input.quantity ? "DISPONIBLE_COMPLETO" : "DISPONIBLE_PARCIAL";
  await tx.pending.update({
    where: { id: input.pendingId },
    data: { availabilityStatus },
  });
  if (input.mayNotifyAvailability && availabilityStatus !== "ESPERANDO") {
    await enqueuePendingAvailabilityNotification(
      { pendingId: input.pendingId, availabilityStatus },
      tx,
    );
  }

  const deficit = computeMissingQuantity(input.quantity, ready);
  const open = await tx.missingItem.findFirst({
    where: {
      originId: input.pendingId,
      productId: input.productId,
      status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] },
    },
    orderBy: { createdAt: "desc" },
  });
  if (open) {
    // `quantity` is the total need and `receivedQuantity` what already came
    // in, so the outstanding part is their difference.
    await tx.missingItem.update({
      where: { id: open.id },
      data: deficit > 0 ? { quantity: open.receivedQuantity + deficit } : { status: "CANCELADO" },
    });
  } else if (deficit > 0) {
    await createMissingItem(
      {
        productId: input.productId,
        quantity: deficit,
        originId: input.pendingId,
        // Same attribution as registration: the need belongs to the pending's
        // owner. Who corrected it is recorded by the audit.
        createdById: input.ownerId,
      },
      tx,
    );
  }
}

export async function updatePending(
  input: UpdatePendingInput,
  now: Date = new Date(),
): Promise<UpdatePendingResult> {
  return prisma.$transaction(async (tx) => {
    // Orden global: products → pendings. Si la corrección va a cambiar el
    // producto, el KEY SHARE que tomaría la FK sobre el producto nuevo se toma
    // ANTES del pendiente. La lectura previa no lleva candado; si el pendiente
    // cambiara entre esta lectura y el lock, su `updatedAt` ya no coincidiría
    // con el testigo del formulario y el paso 5 rechazaría con STALE antes de
    // escribir, así que nunca se escribe un producto sin haberlo bloqueado.
    //
    // INVARIANTE del que depende: toda escritura de `pendings.productId` pasa
    // por `update`/`updateMany` de Prisma, que actualizan `@updatedAt`. Una
    // escritura por SQL crudo de `productId` tendría que actualizar
    // `"updatedAt"` también, o esta lectura sin candado dejaría de ser segura.
    const storedProductId = await readPendingProductId(tx, input.id);
    if (storedProductId !== null) {
      // Global lock order: products → batches → pendings. A correction may
      // release reservations, so it takes the product and the batches it can
      // touch BEFORE the pending, like delivery and reception do. Taking the
      // pending first and the batches later formed a cycle with a delivery of
      // the same pending (batches → pending). It no longer locks every batch
      // of the product: a correction never acquires shelf stock (S2), so the
      // only batches it touches are the ones its own reservations point to.
      await lockProductForPendingReference(tx, input.productId);
      await lockReservationBatchesForPending(tx, input.id);
    }

    const current = await lockPendingForEdit(tx, input.id);
    if (!current) throw new Error("Pending not found");

    const isOwner = current.createdById !== null && current.createdById === input.actorId;
    const correctsAll = input.canManageAll || input.canEditAll;

    // 1. Alcance.
    if (!correctsAll && !isOwner) return rejectUpdate("NOT_OWNER");

    // 2. El cupo de una sola corrección, solo para quien no tiene ninguna de
    //    las dos autoridades.
    if (!correctsAll && current.sellerEditedAt !== null) return rejectUpdate("ALREADY_EDITED");

    // 3. Reglas de estado.
    if (
      current.status === "ENTREGADO" ||
      current.status === "CANCELADO" ||
      current.status === "CLOSED_PARTIAL"
    ) {
      return rejectUpdate("ALREADY_CLOSED");
    }
    // Bajar la cantidad por debajo de lo ya facturado o entregado dejaría la
    // fila afirmando algo que contradice lo que realmente pasó.
    const committed = Math.max(current.deliveredQuantity, current.invoicedQuantity);
    if (input.quantity < committed) return rejectUpdate("BELOW_COMMITTED");

    // 4. Qué campos entran.
    const restricted = !isOwner && !input.canManageAll;
    let protectedValues: PendingProtectedValues | null = null;
    if (restricted) {
      // El formulario ajeno no renderiza estos campos: que lleguen, aunque sea
      // vacíos, es una solicitud que ese formulario no produce.
      if (input.protectedFields.state !== "absent" || input.manualSellerNameSent) {
        return rejectUpdate("INVALID_REQUEST", "campo no permitido en esta corrección");
      }
      const productChanges = input.productId !== current.productId;
      if (productChanges && (current.invoicedQuantity > 0 || current.deliveredQuantity > 0)) {
        return rejectUpdate("PRODUCT_LOCKED");
      }
      // Abastecimiento en curso: cambiar el producto cancelaría el faltante ya
      // pedido y soltaría el stock reservado. Se decide ANTES de escribir nada.
      if (productChanges && (await hasSupplyInProgress(tx, current))) {
        return rejectUpdate("PRODUCT_LOCKED_SUPPLY");
      }
    } else {
      if (input.protectedFields.state === "absent") {
        return rejectUpdate("INVALID_REQUEST", "faltan los datos del cliente");
      }
      if (input.protectedFields.state === "invalid") return rejectUpdate("INVALID_DATA");
      protectedValues = input.protectedFields.values;
      // The owner of a pending with goods set aside cannot change its product
      // without purchasing authority: that would hand the reserved units back
      // and re-source the order. Releasing no longer loses stock (#332), but
      // the decision stays with purchasing. Management on another's row is
      // unchanged.
      if (
        isOwner &&
        !input.canOrder &&
        input.productId !== current.productId &&
        (current.inventoryReadyQuantity > 0 ||
          (await liveReservedQuantityForPending(tx, current.id)) > 0)
      ) {
        return rejectUpdate("PRODUCT_LOCKED_STOCK");
      }
    }

    // 5. Concurrencia optimista, para TODOS los roles.
    if (input.expectedUpdatedAt === null) {
      return rejectUpdate("INVALID_REQUEST", "falta la versión del formulario");
    }
    if (!sameInstant(current.updatedAt, input.expectedUpdatedAt)) return rejectUpdate("STALE");

    // 6. Sin cambios: ni escritura, ni `updatedAt` nuevo, ni cupo consumido.
    const unchanged = protectedValues
      ? allFieldsUnchanged(current, input, protectedValues)
      : operationalFieldsUnchanged(current, input);
    if (unchanged) return { rejection: null, before: current, outcome: "UNCHANGED", restricted };

    // A product or quantity change resizes the claim, never grows it (S2).
    // A product change releases every reservation: they point to batches of
    // the old product. A quantity change keeps the explicit reservations up
    // to what is still owed and releases the rest. This happens BEFORE the
    // new quantity is written: the database rejects ready above quantity, so
    // lowering the quantity with the old claim still in place failed. Kept
    // units never exceed what is owed, and the BELOW_COMMITTED rule above
    // keeps the delivered part within the new quantity.
    const productChanged = current.productId !== input.productId;
    const claimChanges = productChanged || current.quantity !== input.quantity;
    let keptReserved = 0;
    if (claimChanges) {
      const owed = Math.max(input.quantity - current.deliveredQuantity, 0);
      if (productChanged) {
        await releasePendingReservations(tx, current.id);
      } else {
        keptReserved = await trimPendingReservations(tx, current.id, owed);
      }
      await tx.pending.update({
        where: { id: current.id },
        data: {
          inventoryReadyQuantity: current.deliveredQuantity + keptReserved,
          reservedInventoryQuantity: keptReserved,
        },
      });
    }

    // 7. Escritura. La restringida no puede tocar identidad, montos, vendedor
    //    escrito ni dueño: su helper no tiene esas columnas.
    if (protectedValues) {
      await updatePendingDetails(tx, {
        id: current.id,
        productId: input.productId,
        quantity: input.quantity,
        promisedAt: input.promisedAt,
        customerName: protectedValues.customerName,
        customerPhone: protectedValues.customerPhone,
        customerAddress: protectedValues.customerAddress,
        note: input.note,
        manualSellerName: input.manualSellerName,
        zone: input.zone,
        totalAmount: protectedValues.totalAmount,
        paidAmount: protectedValues.paidAmount,
        paymentMethod: protectedValues.paymentMethod,
        // El cupo solo se marca para quien lo tiene: con cualquiera de las dos
        // autoridades se corrige sin límite, y la marca solo esconde el enlace.
        ...(correctsAll ? {} : { sellerEditedAt: now }),
      });
    } else {
      await updatePendingOperationalFields(tx, {
        id: current.id,
        productId: input.productId,
        quantity: input.quantity,
        promisedAt: input.promisedAt,
        zone: input.zone,
        note: input.note,
      });
    }

    // Changing the product invalidates the missing item this pending raised:
    // it was created to source ANOTHER product, so it is cancelled. Then the
    // pending is settled, for a product change and for a quantity change alike
    // (#332): without it a product change left the pending in ESPERANDO with
    // no missing item, invisible to reception, and a quantity change kept
    // a rail that no longer matched what the customer asked for.
    if (productChanged) {
      await tx.missingItem.updateMany({
        where: { originId: current.id, status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
        data: { status: "CANCELADO" },
      });
    }
    if (claimChanges) {
      await settleCorrectedPending(tx, {
        pendingId: current.id,
        productId: input.productId,
        quantity: input.quantity,
        deliveredQuantity: current.deliveredQuantity,
        keptReserved,
        ownerId: current.createdById,
        mayNotifyAvailability: !productChanged && input.quantity < current.quantity,
      });
    }

    return { rejection: null, before: current, outcome: "UPDATED", restricted };
  });
}

/** Lo que la corrección restringida no muestra, y por eso tampoco recibe. */
type RestrictedOmittedField =
  | "customerName"
  | "customerPhone"
  | "customerAddress"
  | "totalAmount"
  | "paidAmount"
  | "paymentMethod"
  | "manualSellerName";

/** El pendiente para un formulario restringido: sin identidad, montos ni vendedor escrito. */
export type RestrictedPendingForEdit = Omit<PendingForEdit, RestrictedOmittedField>;

/** El formulario de corrección: el pendiente, y si la corrección es restringida. */
export type PendingCorrectionView = (
  | {
      /** Con la identidad del cliente minimizada por fila, igual que las listas. */
      pending: PendingForEdit;
      restricted: false;
    }
  | {
      /** Fila ajena sin `canManageAllPendings`: nada de lo que el formulario oculta viaja. */
      pending: RestrictedPendingForEdit;
      restricted: true;
    }) & {
  /**
   * Si el pendiente tiene mercadería apartada (stock asignado o reserva viva).
   * La pantalla bloquea el producto del dueño sin autoridad de compras
   * (contención T9); el servidor vuelve a decidir al guardar.
   */
  stockSetAside: boolean;
};

/**
 * Un pendiente para el formulario de corrección.
 *
 * Devuelve null cuando no existe o cuando quien pregunta no puede corregirlo:
 * la página no tiene que distinguir "no existe" de "no es tuyo" —ambas cosas
 * terminan en la misma pantalla— y no revelar cuál de las dos es evita
 * confirmarle a alguien que un pendiente ajeno existe.
 *
 * El alcance es el mismo del paso 1 de `updatePending`. La identidad del
 * cliente sale con la regla por fila: el formulario restringido no la muestra,
 * y tampoco la recibe.
 */
export async function getPendingForEdit(params: {
  id: string;
  actor: { role: SessionRole; userId: string };
}): Promise<PendingCorrectionView | null> {
  const pending = await prisma.pending.findUnique({
    where: { id: params.id },
    select: {
      id: true,
      productId: true,
      quantity: true,
      status: true,
      createdById: true,
      deliveredQuantity: true,
      invoicedQuantity: true,
      sellerEditedAt: true,
      customerName: true,
      customerPhone: true,
      customerAddress: true,
      note: true,
      manualSellerName: true,
      zone: true,
      totalAmount: true,
      paidAmount: true,
      paymentMethod: true,
      promisedAt: true,
      updatedAt: true,
      inventoryReadyQuantity: true,
      purchaseStatus: true,
    },
  });
  if (!pending) return null;

  const { role, userId } = params.actor;
  const canManageAll = can(role, "canManageAllPendings");
  const isOwner = pending.createdById !== null && pending.createdById === userId;
  if (!canManageAll && !can(role, "canEditAllPendings") && !isOwner) return null;

  const stockSetAside =
    pending.inventoryReadyQuantity > 0 ||
    (await liveReservedQuantityForPending(prisma, pending.id)) > 0;

  if (!isOwner && !canManageAll) {
    // Se quitan las claves, no se vacían: estas props cruzan al navegador, y
    // lo que el formulario restringido no muestra no tiene por qué viajar.
    const {
      customerName: _customerName,
      customerPhone: _customerPhone,
      customerAddress: _customerAddress,
      totalAmount: _totalAmount,
      paidAmount: _paidAmount,
      paymentMethod: _paymentMethod,
      manualSellerName: _manualSellerName,
      ...operational
    } = pending;
    return { pending: operational, restricted: true, stockSetAside };
  }

  const showsIdentity = seesCustomerIdentityOf(role, userId, pending.createdById);
  return {
    pending: showsIdentity
      ? pending
      : { ...pending, customerName: null, customerPhone: null, customerAddress: null },
    restricted: false,
    stockSetAside,
  };
}

// --------------------------------------------------------------------------
// Cola de identidad pendiente (S2b · 2-A) — el borde autorizado.
//
// Acá se decide QUIÉN ve QUÉ, una sola vez, leyendo la política de
// `permissions.ts`. El repositorio recibe el alcance ya resuelto y no vuelve a
// opinar: dos lugares decidiendo lo mismo es cómo una de las dos copias
// termina filtrando, y filtrando en silencio.
// --------------------------------------------------------------------------

/** Un rol sin autoridad para leer la cola. Se lanza ANTES de consultar. */
export class PendingIdentityQueueForbiddenError extends Error {
  constructor(readonly role: SessionRole) {
    super(`El rol ${role} no puede leer la cola de identidad pendiente.`);
    this.name = "PendingIdentityQueueForbiddenError";
  }
}

/**
 * La cola de productos que todavía esperan su código de Orion.
 *
 * Alcance (D8), derivado de `seesAllPendings` y no de una lista nueva de
 * roles: gerencia —SUPERADMIN, ADMIN, SUPERVISOR— ve la cola entera; quien
 * captura y no la ve entera —OPERADOR, BODEGA— ve solo lo que cargó.
 *
 * La lee QUIEN PUEDE RESOLVERLA. Completar una fila es asignarle el código a
 * un producto YA catalogado, y eso exige `canFixProductIdentity`: la tienen
 * SUPERADMIN, ADMIN, SUPERVISOR y BODEGA. OPERADOR no, así que se lo rechaza
 * en el borde en vez de mostrarle una lista sobre la que no puede actuar. Su
 * `canLinkProductIdentity` cubre otro flujo —pegar el código mientras captura
 * un pendiente nuevo—, no esta cola.
 *
 * Es de LECTURA: no marca, no limpia y no toca el historial del aplazamiento.
 */
export async function getPendingIdentityQueue(params: {
  role: SessionRole;
  userId: string;
  cursor?: string | null;
  take?: number;
}): Promise<Paginated<PendingIdentityQueueRow>> {
  // La capacidad que decide es la de RESOLVER, no la de ver el módulo:
  // `canViewPendientes` la tienen los cinco roles, así que como guarda no
  // decidiría nada y taparía la pregunta de para quién es esta cola.
  //
  // El rol se coteja contra `USER_ROLES` ANTES de preguntarle a `can`, porque
  // `can` indexa el mapa de capacidades sin defenderse: con un rol que no
  // existe revienta con un TypeError en vez de responder que no. Un permiso
  // tiene que resolverse en una DECISIÓN, no en un choque —y un choque, si
  // alguien lo atrapa, no se distingue de un fallo de infraestructura.
  const known = (USER_ROLES as readonly string[]).includes(params.role);
  if (!known || !can(params.role, "canFixProductIdentity")) {
    throw new PendingIdentityQueueForbiddenError(params.role);
  }

  // El repositorio lee `ownerId: undefined` como COLA ENTERA. Si un llamador
  // olvida el `userId` de un rol acotado, el descuido se convertiría en una
  // fuga silenciosa: más filas, sin error y sin rastro. Falla fuerte, igual
  // que `getPendingDashboard` con su alcance de dueño.
  const seesAll = seesAllPendings(params.role);
  if (!seesAll && !params.userId) {
    throw new Error("getPendingIdentityQueue: el alcance propio exige userId");
  }

  return listPendingIdentityQueue({
    ownerId: seesAll ? undefined : params.userId,
    cursor: params.cursor,
    take: params.take,
  });
}
