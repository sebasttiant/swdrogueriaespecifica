// --------------------------------------------------------------------------
// Los avisos de llegada que el vendedor tiene que ver.
//
// La cadena existía completa y era INVISIBLE. `inventory-entry.service` encola
// el evento dentro de su propia transacción cuando bodega registra la entrada, y
// `notification-inbox` sabe leer la bandeja de una persona. Entre esas dos
// puntas no había nada: ninguna pantalla, acción ni servicio leía la bandeja, y
// el aviso se escribía en la base sin que el vendedor lo viera nunca.
//
// Este servicio es ese eslabón. No inventa el aviso —lo emite la entrada— ni lo
// entrega por fuera: lo traduce a lo que la pantalla puede mostrar.
//
// SOBRE "LEÍDO": no hay columna de leído y no se agrega una. El aviso deja de
// ser relevante cuando el vendedor hizo lo que el aviso le pedía, así que se
// ata al estado ACTUAL del pendiente. Una marca aparte puede quedar en `false`
// sobre un pendiente ya entregado y seguir gritando para siempre; el estado del
// pendiente no puede mentir sobre sí mismo. Además evita una migración, que
// sobre este backlog sin desplegar es riesgo que no hace falta correr.
// --------------------------------------------------------------------------

import { prisma } from "@/lib/db/prisma";
import { Prisma } from "@/lib/generated/prisma/client";
import { can } from "@/lib/auth/permissions";
import type { SessionRole } from "@/lib/auth/session";
import {
  AGGREGATE_TYPE_PENDING,
  NOTIFICATION_EVENT,
} from "@/server/services/notification-outbox.service";

/** Cuántos avisos mira la pantalla por defecto. */
export const DEFAULT_ARRIVAL_NOTICE_LIMIT = 10;

/**
 * What the notice says about the goods.
 *
 * `LLEGO_BODEGA` is the PHYSICAL arrival: the box is in the store but not yet
 * loaded into inventory, so it does not allow invoicing. It is a different
 * notice from the two availability ones, not a lesser degree of them.
 */
export type ArrivalNoticeStatus =
  | "LLEGO_BODEGA"
  | "DISPONIBLE_PARCIAL"
  | "DISPONIBLE_COMPLETO";

export type ArrivalNotice = {
  pendingId: string;
  productName: string;
  /** Lo que el cliente pidió. */
  quantity: number;
  /** Lo que ya está reservado para él. */
  readyQuantity: number;
  availabilityStatus: ArrivalNoticeStatus;
  /** Nombre del cliente, cuando el pendiente lo tiene cargado. */
  customerName: string | null;
  /** Cuándo bodega informó la llegada. */
  noticedAt: Date;
};

/**
 * A notice plus WHO created the pending. Supervision receives notices of other
 * creators, so customer identity must be decided per row
 * (`seesCustomerIdentityOf`) and that needs the owner. Callers that cross the
 * server→client boundary drop it.
 */
export type ArrivalNoticeRecord = ArrivalNotice & { ownerId: string | null };

/**
 * Who receives a pending's arrival notices (decision S2: "creator and
 * supervisors").
 *
 *   "supervised" — every creator's notices. Supervision is the role axis that
 *                  OPERATES the whole queue (`canManageAllPendings`), the same
 *                  axis that gives the alert bar its global scope.
 *   "own"        — only the notices of pendings the viewer created.
 *
 * READING the whole queue (`canReadAllPendings`) is deliberately not enough:
 * OPERADOR and BODEGA hold it, and an unrelated seller must not inherit another
 * seller's "call your customer". An absent role fails closed to "own".
 */
export type ArrivalNoticeAudience = "supervised" | "own";

export function arrivalNoticeAudienceFor(
  role: SessionRole | undefined,
): ArrivalNoticeAudience {
  return role && can(role, "canManageAllPendings") ? "supervised" : "own";
}

export type ArrivalNoticeOptions = {
  /** Session role of the viewer. Without it the query stays creator-scoped. */
  role?: SessionRole;
};

/**
 * The ONE visibility predicate shared by the list and the count: from the
 * outbox join to the end of `WHERE`. If the bar said "2" and the screen showed
 * one, people would learn to distrust the notice, so neither query may restate
 * it.
 *
 * Each event only counts while the pending is in the state it announced:
 *   - availability events while the pending is DISPONIBLE_*;
 *   - the warehouse-arrival event while it is LLEGO_BODEGA. It used to be
 *     written and then ignored by every reader. Once the entry is loaded the
 *     availability notice takes over, so a pending is never shown twice.
 *
 * Closed pendings (delivered, cancelled, closed partial) fall out through the
 * status filter: the notice clears itself when the seller did what it asked.
 *
 * For the creator, isolation is double —`p."createdById"` AND
 * `n."recipientId"`— because who took the order and who was notified are two
 * different facts. Supervision drops both on purpose: it is told about every
 * creator's arrivals, and it still needs the event to exist (nobody gets a
 * notice for an availability someone edited by hand).
 */
function visibleNoticesPredicate(
  viewerId: string,
  audience: ArrivalNoticeAudience,
): Prisma.Sql {
  const ownOnly =
    audience === "own"
      ? Prisma.sql`
       AND n."recipientId" = ${viewerId}`
      : Prisma.empty;
  const ownerOnly =
    audience === "own"
      ? Prisma.sql`
       AND p."createdById" = ${viewerId}`
      : Prisma.empty;

  // Los estados van como literales en el SQL —no como parámetros— porque son
  // constantes del dominio, no entrada de nadie. `::text` evita tener que
  // castear el enum en cada comparación.
  return Prisma.sql`
      JOIN notification_outbox n
        ON n."aggregateType" = ${AGGREGATE_TYPE_PENDING}
       AND n."aggregateId" = p.id${ownOnly}
       AND (
             (p."availabilityStatus"::text IN ( 'DISPONIBLE_PARCIAL', 'DISPONIBLE_COMPLETO' )
              AND n."eventType" IN ( ${NOTIFICATION_EVENT.pendingAvailabilityPartial}, ${NOTIFICATION_EVENT.pendingAvailabilityFull} ))
          OR (p."availabilityStatus"::text = 'LLEGO_BODEGA'
              AND n."eventType" = ${NOTIFICATION_EVENT.pendingArrivedWarehouse})
           )
     WHERE p.status::text IN ('PENDIENTE', 'PARCIAL')${ownerOnly}`;
}

/**
 * Los avisos vivos de una persona, del que espera hace más tiempo al más
 * reciente.
 *
 * EL ORDEN DE LA CONSULTA IMPORTA, y antes estaba al revés. Se leían los 50
 * eventos más nuevos de la bandeja y recién después se descartaban los de
 * pendientes ya cerrados. Un vendedor con volumen —sesenta pedidos atendidos
 * esta semana— dejaba de ver al cliente que espera desde el lunes: los eventos
 * nuevos gastaban el cupo y el aviso vivo quedaba afuera. Fallaba en silencio,
 * y justo cuando más movimiento hay.
 *
 * Ahora manda el pendiente. El conjunto de avisos vivos lo determina la tabla
 * de pendientes —abiertos, con un aviso emitido para su estado actual—, que son
 * decenas, no el historial de eventos, que solo crece. Who sees which pendings
 * is decided by `arrivalNoticeAudienceFor`; see `visibleNoticesPredicate`.
 *
 * `MIN(createdAt)` es cuándo empezó la espera de ESE cliente: un pendiente que
 * pasó a parcial y después a completo tiene dos eventos, y el que importa es el
 * primero. El `LIMIT` cae sobre el conjunto ya filtrado, así que un pendiente
 * cerrado no puede volver a consumir el cupo de uno vivo.
 */
export async function listArrivalNotices(
  recipientId: string,
  options: ArrivalNoticeOptions & { limit?: number } = {},
): Promise<ArrivalNoticeRecord[]> {
  const limit = options.limit ?? DEFAULT_ARRIVAL_NOTICE_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`limit debe ser un entero positivo, se recibió ${limit}`);
  }
  const audience = arrivalNoticeAudienceFor(options.role);

  type Fila = {
    id: string;
    ownerId: string | null;
    quantity: number;
    inventoryReadyQuantity: number;
    availabilityStatus: string;
    customerName: string | null;
    productName: string;
    noticedAt: Date;
  };

  const filas = await prisma.$queryRaw<Fila[]>`
    SELECT p.id,
           p."createdById" AS "ownerId",
           p.quantity,
           p."inventoryReadyQuantity",
           p."availabilityStatus"::text AS "availabilityStatus",
           p."customerName",
           pr.name AS "productName",
           MIN(n."createdAt") AS "noticedAt"
      FROM pendings p
      JOIN products pr ON pr.id = p."productId"
      ${visibleNoticesPredicate(recipientId, audience)}
     GROUP BY p.id, pr.name
     ORDER BY MIN(n."createdAt") ASC, p.id ASC
     LIMIT ${limit}
  `;

  return filas.map((fila) => ({
    pendingId: fila.id,
    ownerId: fila.ownerId,
    productName: fila.productName,
    quantity: fila.quantity,
    readyQuantity: fila.inventoryReadyQuantity,
    availabilityStatus: fila.availabilityStatus as ArrivalNoticeStatus,
    customerName: fila.customerName,
    noticedAt: fila.noticedAt,
  }));
}

// --------------------------------------------------------------------------
// Cuántos avisos tiene esperando esta persona.
//
// Existe aparte de `listArrivalNotices` porque la barra de alertas se pinta en
// TODAS las pantallas y ahí solo hace falta el número: traer diez filas con
// nombre de cliente y cantidades para mostrar un "2" sería pagar el detalle en
// cada render y, de paso, mover datos del cliente a una superficie que no los
// muestra.
//
// The filters are not a copy of the list's: both queries embed the same
// `visibleNoticesPredicate`, so the count and the screen cannot drift.
// `arrival-notice-count.pg.test.ts` compara los dos contra PostgreSQL real.
//
// Cuenta PENDIENTES, no eventos: un pendiente que acumuló el aviso parcial y
// después el completo es UN aviso. Por eso el `COUNT(DISTINCT p.id)` y no un
// `COUNT(*)` sobre el join, que lo contaría dos veces.
// --------------------------------------------------------------------------
export async function countArrivalNotices(
  recipientId: string,
  options: ArrivalNoticeOptions = {},
): Promise<number> {
  const audience = arrivalNoticeAudienceFor(options.role);
  const filas = await prisma.$queryRaw<{ total: bigint }[]>`
    SELECT COUNT(DISTINCT p.id) AS total
      FROM pendings p
      ${visibleNoticesPredicate(recipientId, audience)}
  `;

  // `COUNT` vuelve como BIGINT y Prisma lo entrega como `bigint`. Convertirlo
  // acá evita que un `bigint` se escape a la pantalla, donde `JSON.stringify`
  // lanza y tumbaría la barra entera por un número.
  return Number(filas[0]?.total ?? 0);
}
