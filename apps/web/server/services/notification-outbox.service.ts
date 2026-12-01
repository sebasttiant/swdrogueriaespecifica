// --------------------------------------------------------------------------
// Servicio del outbox de notificaciones (T5.1 — avisos al dueño).
//
// Encola EXACTAMENTE un evento por transición de disponibilidad, en la misma
// transacción que cambió el pendiente.
//
// DOS COSAS LAS DECIDE ESTE SERVICIO Y NO EL LLAMADOR, y por la misma razón:
// una garantía que dependa de que el llamador se acuerde no es una garantía.
//
//   El destinatario sale del agregado —el vendedor que creó el pendiente, o
//   supervisión cuando no tiene creador—. No hay parámetro para pasarlo: lo
//   que no existe en la firma no se puede equivocar.
//
//   La clave de transición sale del estado alcanzado. Si viniera de afuera, un
//   llamador que generara un UUID nuevo en cada intento haría que el índice
//   único no choque nunca: el dedupe se vería correcto en las pruebas y en
//   producción el dueño recibiría el mismo aviso una vez por reintento.
//
// El transporte externo es at-least-once; la presentación in-app lee el outbox
// directo y no depende de que nadie marque nada (D5).
// --------------------------------------------------------------------------

import { can, USER_ROLES } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import type { NotificationOutbox, Prisma } from "@/lib/generated/prisma/client";
import {
  enqueueOutboxEvent,
  fingerprintOf,
  type EnqueueOutboxEventData,
} from "@/server/repositories/notification-outbox.repository";

export const AGGREGATE_TYPE_PENDING = "Pending";

export const NOTIFICATION_EVENT = {
  pendingAvailabilityPartial: "pending.availability.partial",
  pendingAvailabilityFull: "pending.availability.full",
  // LLEGADA FÍSICA. Es un aviso DISTINTO de los de disponibilidad y no un
  // grado menor de ellos: dice "la caja está en la droguería", no "podés
  // facturar". Entre los dos hay un paso —cargar la entrada— y confundirlos
  // hace que el vendedor le prometa al cliente algo que el sistema todavía no
  // puede cumplir.
  pendingArrivedWarehouse: "pending.arrival.warehouse",
} as const;

export type AvailabilityStatus = "DISPONIBLE_PARCIAL" | "DISPONIBLE_COMPLETO";

export type PendingAvailabilityNotification = {
  pendingId: string;
  availabilityStatus: AvailabilityStatus;
};

/**
 * La transición ES el estado alcanzado.
 *
 * El pendiente ya identifica al agregado en la clave única, así que alcanza con
 * el estado para distinguir "pasó a parcial" de "pasó a completo" y para que un
 * reintento de la misma transición produzca la misma clave por construcción.
 *
 * Consecuencia buscada: si un pendiente vuelve a parcial después de haber
 * estado en parcial, no se avisa de nuevo. El vendedor ya sabe que hay stock
 * parcial; repetirlo es ruido, no información.
 */
function transitionKeyFor(availabilityStatus: AvailabilityStatus): string {
  return availabilityStatus;
}

/**
 * Supervision, by the same capability that gives it every creator's notices
 * in `arrivalNoticeAudienceFor`. Derived from the matrix, never listed by hand.
 */
const SUPERVISION_ROLES = USER_ROLES.filter((role) => can(role, "canManageAllPendings"));

/**
 * Who an event of this pending is addressed to (decision S2: "creator and
 * supervisors").
 *
 *   - With a creator: the creator only. Supervision already reads every
 *     creator's notice through the audience predicate; it needs no copy.
 *   - Without a creator: every active supervisor. The outbox row needs a
 *     recipient, and before this an ownerless pending got NO event, so
 *     supervision never learned it could be invoiced. Creator-only audiences
 *     still see nothing: `visibleNoticesPredicate` requires
 *     `p."createdById" = viewer`, which an ownerless pending never matches.
 *
 * `createdBy` is `null` for ownerless pendings; the returned `ownerId` lets the
 * caller keep returning "the creator's event" exactly as before.
 */
async function recipientsOf(
  pendingId: string,
  client: Prisma.TransactionClient,
): Promise<{ pendingId: string; ownerId: string | null; recipientIds: string[] } | null> {
  const pending = await client.pending.findUnique({
    where: { id: pendingId },
    select: { id: true, createdById: true },
  });
  if (!pending) return null;
  if (pending.createdById) {
    return { pendingId: pending.id, ownerId: pending.createdById, recipientIds: [pending.createdById] };
  }
  const supervisors = await client.user.findMany({
    where: { active: true, archivedAt: null, role: { in: [...SUPERVISION_ROLES] } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return { pendingId: pending.id, ownerId: null, recipientIds: supervisors.map((user) => user.id) };
}

/**
 * Enqueues the same event for every recipient, one after another inside the
 * caller's transaction. Returns the creator's event, or `null` for an ownerless
 * pending: that contract predates the supervision fan-out and stays intact.
 */
async function enqueueForRecipients(
  target: { ownerId: string | null; recipientIds: string[] },
  data: Omit<EnqueueOutboxEventData, "recipientId"> & { fingerprint: string },
  client: Prisma.TransactionClient,
): Promise<NotificationOutbox | null> {
  let ownerEvent: NotificationOutbox | null = null;
  for (const recipientId of target.recipientIds) {
    const event = await enqueueOutboxEvent({ ...data, recipientId }, client);
    if (recipientId === target.ownerId) ownerEvent = event;
  }
  return ownerEvent;
}

/**
 * Encola el aviso de LLEGADA FÍSICA para el dueño del pendiente.
 *
 * "Ya llegó a la droguería, pero todavía no está cargado al inventario."
 *
 * NO habilita facturar y no afirma que haya inventario asignado: eso lo dice
 * el aviso de disponibilidad, después de que bodega registre la entrada. Son
 * dos hechos distintos y por eso son dos eventos distintos.
 *
 * Idempotente por el mismo mecanismo que los otros: la clave de transición es
 * el estado alcanzado, así que volver a marcar la llegada —o recargar la
 * página— no encola un segundo aviso.
 */
export async function enqueuePendingArrivalNotification(
  pendingId: string,
  client: Prisma.TransactionClient = prisma,
): Promise<NotificationOutbox | null> {
  const target = await recipientsOf(pendingId, client);
  if (!target) return null;

  const eventType = NOTIFICATION_EVENT.pendingArrivedWarehouse;
  const payload = { pendingId: target.pendingId, availabilityStatus: "LLEGO_BODEGA" };

  return enqueueForRecipients(
    target,
    {
      eventType,
      aggregateType: AGGREGATE_TYPE_PENDING,
      aggregateId: target.pendingId,
      transitionKey: "LLEGO_BODEGA",
      payload,
      fingerprint: fingerprintOf(eventType, payload),
    },
    client,
  );
}

/**
 * Encola la notificación de disponibilidad para el dueño del pendiente.
 *
 * Devuelve el evento del dueño, o `null` cuando el pendiente no existe o no
 * tiene dueño. Sin dueño el aviso igual se encola para cada supervisor activo
 * (`recipientsOf`): no hay vendedor a quien avisar, pero supervisión sí tiene
 * que enterarse. Cualquier otra falla de lectura se propaga — si el pendiente
 * existe pero no se puede leer, el flujo debe saberlo.
 */
export async function enqueuePendingAvailabilityNotification(
  input: PendingAvailabilityNotification,
  client: Prisma.TransactionClient = prisma,
): Promise<NotificationOutbox | null> {
  const target = await recipientsOf(input.pendingId, client);
  if (!target) return null;

  const eventType =
    input.availabilityStatus === "DISPONIBLE_COMPLETO"
      ? NOTIFICATION_EVENT.pendingAvailabilityFull
      : NOTIFICATION_EVENT.pendingAvailabilityPartial;

  const payload = {
    pendingId: target.pendingId,
    availabilityStatus: input.availabilityStatus,
  };

  return enqueueForRecipients(
    target,
    {
      eventType,
      aggregateType: AGGREGATE_TYPE_PENDING,
      aggregateId: target.pendingId,
      transitionKey: transitionKeyFor(input.availabilityStatus),
      payload,
      fingerprint: fingerprintOf(eventType, payload),
    },
    client,
  );
}
