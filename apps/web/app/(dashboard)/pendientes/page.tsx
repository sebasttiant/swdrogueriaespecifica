import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader } from "@/app/_components/app-shell/page-header";
import { can, seesAllPendings, seesCustomerIdentityOf } from "@/lib/auth/permissions";
import { pendingViewerFor } from "@/features/pendientes/fulfillment-notice";
import { requireCapability } from "@/lib/auth/require-role";
import { Card, CardTitle } from "@/app/_components/ui/card";
import { MAX_PAGE_SIZE } from "@/lib/pagination";
import { cn } from "@/lib/utils/cn";
import type { PendingScope } from "@/server/repositories/pending.repository";
import {
  PendingForm,
  type ProductOption,
} from "@/features/pendientes/pending-form";
import { ArrivalNoticesLive } from "@/features/pendientes/arrival-notices-live";
import { PendingCompactList } from "@/features/pendientes/pending-compact-list";
import { PendingList } from "@/features/pendientes/pending-list";
import { PendingReviewFilters } from "@/features/pendientes/pending-review-filters";
import {
  parseReviewAxes,
  reviewHref,
  reviewPageHref,
} from "@/features/pendientes/review-axes";
import { getProducts } from "@/server/services/product.service";
import { listArrivalNotices } from "@/server/services/arrival-notice.service";
import { getPendings, getUsedZones } from "@/server/services/pending.service";

export const metadata: Metadata = { title: "Pendientes" };

export default async function PendientesPage({
  searchParams,
}: {
  searchParams: Promise<{
    cursor?: string;
    scope?: string;
    view?: string;
    purchase?: string;
    availability?: string;
    customer?: string;
    /** La ventana de entrega, igual que en Revisión de pendientes. */
    entrega?: string;
  }>;
}) {
  const session = await requireCapability("canViewPendientes");
  // Ver la cola entera ≠ mutarla: la regla vive en `seesAllPendings`, una sola
  // vez. Las acciones de cumplimiento siguen gateando con `canManageAllPendings`,
  // que se deriva donde se usa (`pendingViewerFor`, `editScopeFor`) y por eso
  // esta pantalla ya no necesita el booleano suelto.
  const canSeeAll = seesAllPendings(session.user.role);
  // La identidad del cliente se decide FILA POR FILA en el service: cada uno ve
  // la de sus propios pendientes, y la de los ajenos solo con
  // `canViewCustomerIdentity`. La pantalla solo le dice quién mira.
  const identityViewer = { role: session.user.role, userId: session.user.id };
  const canDeliver = can(session.user.role, "canDeliverPendings");
  const canCancel = can(session.user.role, "canCancelPendings");
  // Quién mira la cola. Autoridad y ALCANCE viajan juntos y explícitos: la fila
  // decide con `invoiceAffordance`, `canDeliverRow`, `canEditRow`…, no la
  // pantalla con un booleano de rol.
  const viewer = pendingViewerFor(session.user.role, session.user.id);
  // Estado de gestión: autoridad de compras (gerencia). Reusa la misma
  // capability que pedir un faltante, no la de cancelar.
  const canManageStatus = can(session.user.role, "canSetPendingManagementStatus");
  const canWriteObservation = can(session.user.role, "canWriteManagementObservation");
  // Depósito de compra: gerencia y bodega. El MISMO booleano decide si la
  // consulta lee la columna y si la lista la pinta.
  const canManagePurchaseDeposit = can(session.user.role, "canManagePurchaseDeposit");

  // Arrival notices go to the creator AND supervision (decision S2). The
  // SESSION role travels so the first paint shows the same audience as the
  // 15-second poll (`listArrivalNoticesAction`); reading the whole queue does
  // not widen it — `arrivalNoticeAudienceFor` decides. Supervision receives
  // other creators' rows, so customer identity is decided per row with each
  // row's owner, and the owner id never reaches the client component.
  const arrivalNotices = (
    await listArrivalNotices(session.user.id, { role: session.user.role })
  ).map(({ ownerId, ...notice }) => ({
    ...notice,
    customerName: seesCustomerIdentityOf(session.user.role, session.user.id, ownerId)
      ? notice.customerName
      : null,
  }));

  const { cursor, scope: rawScope, view: rawView, ...rawAxes } = await searchParams;

  // Los ejes salen de la URL con la misma desconfianza que el scope: un valor
  // que no está en el enum se descarta y equivale a no filtrar. Estos strings
  // terminan en una consulta contra enums de PostgreSQL.
  const axes = parseReviewAxes(rawAxes);

  // LISTADO por defecto: es la vista que pidió gerencia y la que se lee de un
  // vistazo con decenas de pendientes por hora. El detalle —cliente, teléfono,
  // dirección, abonos, entrega— queda a un toque para quien lo necesite.
  const view = rawView === "detalle" ? "detalle" : "lista";

  // El scope viene de la URL: cualquier valor que no sea exactamente "history"
  // cae en la vista operativa. Un `?scope=cualquier-cosa` no abre los cerrados.
  const scope: PendingScope = rawScope === "history" ? "history" : "active";

  // Opciones rápidas para abrir el formulario. La búsqueda server-side del
  // propio formulario cubre el catálogo completo; esta página inicial ya no
  // decide qué productos existen ni limita cuáles puede elegir el operador.
  const [products, pendings, zones] = await Promise.all([
    getProducts({ take: MAX_PAGE_SIZE, active: true }),
    getPendings({
      cursor,
      scope,
      axes,
      identityViewer,
      canViewPurchaseDeposit: canManagePurchaseDeposit,
      ownerId: canSeeAll ? undefined : session.user.id,
      now: new Date(),
    }),
    getUsedZones(),
  ]);

  const productOptions: ProductOption[] = products.items
    .filter((product) => product.active)
    .map((product) => ({
      id: product.id,
      name: product.name,
      code: product.code,
      orionCode: product.orionCode,
      // La presentación viaja para MOSTRARSE junto al producto elegido. El
      // formulario no la edita: el catálogo es compartido.
      unit: product.unit,
    }));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Pendientes"
        description="Solicitudes de clientes. Si no hay stock suficiente, se genera un faltante automático."
      />

      {/* Arriba del formulario a propósito: lo que ya llegó es acción
          pendiente sobre un cliente que está esperando, y eso pesa más que
          cargar un pedido nuevo. */}
      {/* Customer identity was already minimized per row above, with the same
          rule the poll applies in `listArrivalNoticesAction`. */}
      <ArrivalNoticesLive initialNotices={arrivalNotices} canViewCustomerIdentity />

      <Card className="space-y-4">
        <CardTitle>Nuevo pendiente</CardTitle>
        <PendingForm products={productOptions} zones={zones} />
      </Card>

      {/* El historial es una vista aparte: los cerrados no se mezclan con lo que
          todavía hay que atender. Cambiar de scope vuelve a la primera página,
          porque el cursor de una vista no es válido en la otra. */}
      <nav aria-label="Vista de pendientes" className="flex gap-2 text-sm font-semibold">
        <Link prefetch={false}
          href={reviewHref({ scope: "active", view, axes })}
          aria-current={scope === "active" ? "page" : undefined}
          className={cn(
            "rounded-lg px-3 py-1.5 transition-colors",
            scope === "active"
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:bg-muted",
          )}
        >
          Abiertos
        </Link>
        <Link prefetch={false}
          href={reviewHref({ scope: "history", view, axes })}
          aria-current={scope === "history" ? "page" : undefined}
          className={cn(
            "rounded-lg px-3 py-1.5 transition-colors",
            scope === "history"
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:bg-muted",
          )}
        >
          Historial
        </Link>
      </nav>

      {/* Revisión por ejes: acotan QUÉ se lista. Quién ve qué no se toca acá —
          eso ya lo resolvieron la capacidad y el `ownerId` de arriba. */}
      <PendingReviewFilters axes={axes} scope={scope} view={view} />

      {/* Listado PRIMERO: es la vista con la que se trabaja —producto,
          cantidad, vendedor, estado y la acción— y por eso va antes. "Detalle"
          queda segundo, para cuando hace falta el cliente, el teléfono, la
          dirección o los abonos. */}
      <nav aria-label="Formato de la lista" className="flex gap-2 text-sm font-semibold">
        <Link prefetch={false}
          href={reviewHref({ scope, view: "lista", axes })}
          aria-current={view === "lista" ? "page" : undefined}
          className={cn(
            "inline-flex min-h-11 items-center rounded-lg px-4 transition-colors",
            view === "lista"
              ? "bg-primary text-primary-foreground"
              : "bg-muted/60 text-muted-foreground hover:bg-muted",
          )}
        >
          Listado
        </Link>
        <Link prefetch={false}
          href={reviewHref({ scope, view: "detalle", axes })}
          aria-current={view === "detalle" ? "page" : undefined}
          className={cn(
            "inline-flex min-h-11 items-center rounded-lg px-4 transition-colors",
            view === "detalle"
              ? "bg-primary text-primary-foreground"
              : "bg-muted/60 text-muted-foreground hover:bg-muted",
          )}
        >
          Detalle
        </Link>
      </nav>

      {view === "lista" ? (
        <PendingCompactList
          items={pendings.items}
          canOrder={canManageStatus}
          canWriteObservation={canWriteObservation}
          canViewPurchaseDeposit={canManagePurchaseDeposit}
          canDeliver={canDeliver}
          viewer={viewer}
          canCancel={canCancel}
          // Corregir: sobre qué filas lo decide `viewer.editScope`
          // (`canManageAllPendings` o `canEditAllPendings` corrigen cualquiera).
          // El servidor vuelve a decidir; acá solo se ofrece el enlace.
          canEdit={can(session.user.role, "canCreatePendientes")}
          // Seguimiento sobre la MISMA fila: cliente, teléfono, zona, saldo y
          // la nota del vendedor.
          //
          // Depende SOLO de `canViewCustomerIdentity`. Llevaba además un
          // `canManageAll &&`, y ese AND era el defecto que reportó gerencia el
          // 2026-10-22: esta es la vista POR DEFECTO, y quien no gestiona la
          // cola ajena —mostrador, caja, bodega— la veía sin el dato con el que
          // se llama al cliente. Gestionar y VER son ejes distintos; exigir los
          // dos para leer confundía autoridad con lectura.
          canFollowUp={can(session.user.role, "canViewCustomerIdentity")}
          nextCursor={pendings.nextCursor}
          pageHref={(nextCursor) =>
            reviewPageHref({ scope, view: "lista", axes, cursor: nextCursor })
          }
        />
      ) : (
        <PendingList
          items={pendings.items}
          nextCursor={pendings.nextCursor}
          canDeliver={canDeliver}
          canCancel={canCancel}
          canManageStatus={canManageStatus}
          canWriteObservation={canWriteObservation}
          canManagePurchaseDeposit={canManagePurchaseDeposit}
          viewer={viewer}
          scope={scope}
          pageHref={(nextCursor) =>
            reviewPageHref({ scope, view: "detalle", axes, cursor: nextCursor })
          }
        />
      )}
    </div>
  );
}
