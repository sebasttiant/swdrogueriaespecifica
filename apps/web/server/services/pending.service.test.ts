import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock del cliente Prisma: NO tocamos DB real. `$transaction` corre el callback
// con un `tx` falso y re-propaga si falla, igual que la transacción interactiva
// real — el rollback de la fila lo garantiza Prisma; acá verificamos que ambas
// escrituras viven en UNA sola transacción y que el error no se traga.
const { prismaMock, tx } = vi.hoisted(() => {
  const tx = {
    pending: {
      aggregate: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    pendingDelivery: { create: vi.fn(), findUnique: vi.fn() },
    // Real `enqueuePendingAvailabilityNotification` runs against this tx: the
    // notice must be written in the SAME transaction that made the pending ready.
    notificationOutbox: { findUnique: vi.fn(), create: vi.fn() },
    // Supervision recipients of an ownerless pending's notice.
    user: { findMany: vi.fn() },
    missingItem: { create: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    pendingInventoryReservation: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), delete: vi.fn(), update: vi.fn(), groupBy: vi.fn() },
    productBatch: { aggregate: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    product: { create: vi.fn() },
    // `lockPendingForUpdate` usa `$queryRaw` (SELECT ... FOR UPDATE), no
    // `findUnique`: bajo READ COMMITTED una relectura plana dentro de la
    // transacción no bloquea nada. Los tests afirman el SQL del lock, no solo
    // que "se usó el tx".
    $queryRaw: vi.fn(),
  };
  const prismaMock = {
    $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
    // Nada del ciclo de entrega debe correr fuera de la transacción: tanto
    // `deliverPending` como `cancelPendingCommitment` toman el lock y escriben
    // con el `tx`. Los tests verifican que estas llamadas queden en cero.
    pending: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    missingItem: { findFirst: vi.fn() },
    product: { findUnique: vi.fn() },
    pendingInventoryReservation: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  };
  return { prismaMock, tx };
});

// El SQL del lock, tal como lo emite el tagged template de `$queryRaw`.
function lockSqlFrom(call: readonly unknown[]): string {
  return (call[0] as readonly string[]).join("?");
}

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaMock }));

// Mock parcial del repositorio de pendientes para `getPendings`/`getPendingDashboard`:
// `createPending` queda REAL (delega a `importOriginal`) porque los tests de
// `registerPending` de arriba dependen de que corra contra el `tx` mockeado de
// Prisma. Solo las funciones de lectura se mockean, igual que
// `missing-item.service.test.ts` mockea su repositorio.
const { repo } = vi.hoisted(() => ({
  repo: {
    countOpenPendings: vi.fn(),
    countOverduePendings: vi.fn(),
    countUpcomingPendings: vi.fn(),
    listPendings: vi.fn(),
    findPendingInView: vi.fn(),
    listPendingIdentityQueue: vi.fn(),
    listUrgentPendings: vi.fn(),
    updatePendingManagementStatus: vi.fn(),
  },
}));

vi.mock("@/server/repositories/pending.repository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/repositories/pending.repository")>();
  return { ...actual, ...repo };
});

import {
  cancelPendingCommitment,
  contactPending,
  deliverPending,
  getPendingDashboard,
  getPendingForEdit,
  getPendingInView,
  getPendings,
  getPendingIdentityQueue,
  PendingIdentityQueueForbiddenError,
  invoicePending,
  resolveWaitlistDecision,
  updatePending,
  registerPending,
  setPendingManagementStatus,
} from "./pending.service";
import type {
  PendingForDelivery,
  PendingListItem,
} from "@/server/repositories/pending.repository";
import type { SessionRole } from "@/lib/auth/session";
import { can, invoiceScopeFor, USER_ROLES } from "@/lib/auth/permissions";
import { AUDIT_ACTIONS, AUDIT_MODULES } from "@/lib/constants/audit";

// `promisedAt` va como instante UTC EXPLÍCITO (con la Z). Sin ella, JavaScript
// interpreta el literal como hora LOCAL, y el `toISOString()` con el que se arma
// la huella del pedido daría un valor distinto según la zona de la máquina: los
// tests de idempotencia pasarían en CI (UTC) y fallarían en cualquier equipo de
// la droguería (America/Bogota, UTC-5).
const baseInput = {
  productId: "prod_1",
  quantity: 5,
  promisedAt: new Date("2026-06-09T14:30:00Z"),
  createdById: "user_1",
  idempotencyKey: "00000000-0000-4000-8000-000000000001",
};

// Stock FÍSICO en estantería, y cuánto de ese stock ya está comprometido con
// otros pendientes abiertos. La disponibilidad de un pendiente nuevo sale de la
// resta: se LEE el lote, nunca se lo modifica.
function mockStock(quantity: number, committedToOtherPendings = 0) {
  // One physical batch, locked FOR UPDATE; live reservations of other open
  // pendings are read afterwards and subtracted. The batch itself is never
  // written by a registration.
  tx.$queryRaw.mockResolvedValue(quantity > 0 ? [{ id: "batch-1", quantity }] : []);
  tx.pendingInventoryReservation.groupBy.mockResolvedValue(
    committedToOtherPendings > 0
      ? [{ batchId: "batch-1", _sum: { quantity: committedToOtherPendings } }]
      : [],
  );
}

// Typed fixture for `listPendings`/`listUrgentPendings` rows — mirrors
// `PendingListItem` exactly so tests catch accidental field drops/renames,
// not just a missing PII null-out.
function pendingRow(overrides: Partial<PendingListItem> = {}): PendingListItem {
  return {
    id: "pending-1",
    quantity: 5,
    status: "PENDIENTE",
    promisedAt: new Date("2026-07-10T10:00:00.000Z"),
    customerName: "Juan Pérez",
    note: null,
    customerPhone: "3001234567",
    customerAddress: "Calle 10 #43-20",
    createdBy: { id: "user-1", name: "Juan Esteban" },
    zone: "Norte",
    totalAmount: 50_000,
    paidAmount: 20_000,
    paymentMethod: null,
    createdAt: new Date("2026-07-09T10:00:00.000Z"),
    deliveredQuantity: 0,
    cancelledQuantity: 0,
    identitySkippedReason: null,
    requestedLaboratory: null,
    product: {
      id: "prod-1",
      name: "Paracetamol",
      code: "P-001",
      unit: "unidad",
      orionCode: null,
    },
    ...overrides,
  };
}

// Quién mira, para la minimización de identidad por fila. Las filas de
// `pendingRow` las creó "user-1": el vendedor de acá NO es su dueño, así que
// sin `canViewCustomerIdentity` no ve al cliente; la supervisión lo ve siempre.
const FOREIGN_VIEWER = { role: "OPERADOR", userId: "someone-else" } as const;
const FULL_VIEWER = { role: "SUPERVISOR", userId: "sup-1" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$transaction.mockImplementation(
    (fn: (client: typeof tx) => unknown) => fn(tx),
  );
  // Prisma devuelve un arreglo vacío, nunca undefined. Sin este default el
  // mock obligaba al código de producción a defenderse de un caso que la base
  // no produce.
  tx.pendingInventoryReservation.findMany.mockResolvedValue([]);
  // Same reason: an ownerless pending's notice looks up supervision, and
  // `findMany` answers an array even when nobody matches.
  tx.user.findMany.mockResolvedValue([]);
  // Sin clave de idempotencia (la mayoría de los tests) este mock ni se
  // consulta; con clave, "ninguna entrega la usó todavía" es el default sano.
  tx.pendingDelivery.findUnique.mockResolvedValue(null);
});

describe("registerPending", () => {
  it("con stock suficiente: crea el pendiente y NO crea faltante", async () => {
    tx.pending.create.mockResolvedValue({ id: "pend_1" });
    mockStock(10); // 10 >= 5 → sin déficit

    const result = await registerPending(baseInput);

    expect(result.pending.id).toBe("pend_1");
    expect(result.missingQuantity).toBe(0);
    expect(result.missingItem).toBeNull();
    expect(tx.missingItem.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    // Registrar el pedido de un cliente NO puede mover el conteo físico del
    // lote: el inventario de la droguería solo baja cuando hay una venta.
    expect(tx.productBatch.update).not.toHaveBeenCalled();
    expect(tx.pending.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inventoryReadyQuantity: 5,
          reservedInventoryQuantity: 5,
        }),
      }),
    );
  });

  it("no promete dos veces las mismas unidades a dos clientes", async () => {
    tx.pending.create.mockResolvedValue({ id: "pend_b" });
    tx.missingItem.create.mockResolvedValue({ id: "miss_b", quantity: 4 });
    // 5 en estantería, 4 ya comprometidas con otro pendiente abierto: a este
    // pedido de 5 solo le queda 1, y los otros 4 hay que comprarlos.
    mockStock(5, 4);

    const result = await registerPending(baseInput);

    expect(result.sellableStock).toBe(1);
    expect(result.missingQuantity).toBe(4);
    expect(tx.productBatch.update).not.toHaveBeenCalled();
  });

  it("con stock insuficiente: crea el pendiente y un faltante por el déficit", async () => {
    tx.pending.create.mockResolvedValue({ id: "pend_2" });
    tx.missingItem.create.mockResolvedValue({
      id: "miss_1",
      productId: "prod_1",
      quantity: 3,
      originId: "pend_2",
    });
    mockStock(2); // requested 5 - stock 2 = déficit 3

    const result = await registerPending(baseInput);

    expect(result.pending.id).toBe("pend_2");
    expect(result.missingQuantity).toBe(3);
    expect(result.missingItem?.id).toBe("miss_1");
    expect(tx.missingItem.create).toHaveBeenCalledTimes(1);
    // El faltante se crea por el déficit y enlazado al pendiente origen.
    expect(tx.missingItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ quantity: 3, originId: "pend_2" }),
      }),
    );
    // Ambas escrituras en la misma transacción y sobre el mismo tx client.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("producto manual: crea el producto marcado para revisión y luego el pendiente + faltante completo", async () => {
    const { productId: _omit, ...withoutProduct } = baseInput;
    tx.product.create.mockResolvedValue({ id: "prod_manual", needsReview: true });
    tx.pending.create.mockResolvedValue({ id: "pend_m", productId: "prod_manual" });
    tx.missingItem.create.mockResolvedValue({
      id: "miss_m",
      productId: "prod_manual",
      quantity: 5,
      originId: "pend_m",
    });
    mockStock(0); // producto nuevo: sin lotes → stock 0 → faltante = cantidad total

    const result = await registerPending({
      ...withoutProduct,
      manual: { name: "Ibuprofeno jarabe", unit: "frasco" },
    });

    // El producto se creó marcado para revisión, con código autogenerado.
    expect(tx.product.create).toHaveBeenCalledTimes(1);
    const createArg = tx.product.create.mock.calls[0]![0];
    expect(createArg.data).toMatchObject({
      name: "Ibuprofeno jarabe",
      unit: "frasco",
      needsReview: true,
      provisionalNormalizedName: "ibuprofeno jarabe",
    });
    expect(createArg.data.code).toMatch(/^MAN-/);
    // El pendiente y el faltante quedan enlazados al producto recién creado.
    expect(tx.pending.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ productId: "prod_manual" }),
      }),
    );
    expect(result.createdProduct?.id).toBe("prod_manual");
    expect(result.missingQuantity).toBe(5);
    expect(result.missingItem?.id).toBe("miss_m");
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("si otro manual con el mismo nombre gana la carrera, rechaza sin crear pendiente ni faltante", async () => {
    const { productId: _omit, ...withoutProduct } = baseInput;
    tx.product.create.mockRejectedValue({ code: "P2002" });
    prismaMock.product.findUnique.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
      "provisionalNormalizedName" in where
        ? Promise.resolve({ id: "winner", name: "Ibuprofeno jarabe" })
        : Promise.resolve(null),
    );

    await expect(
      registerPending({
        ...withoutProduct,
        manual: { name: "  IBUPROFENO   JARABE  ", unit: "frasco" },
      }),
    ).rejects.toMatchObject({
      name: "ManualProductNameConflictError",
      holder: { id: "winner", name: "Ibuprofeno jarabe" },
    });

    expect(tx.pending.create).not.toHaveBeenCalled();
    expect(tx.missingItem.create).not.toHaveBeenCalled();
  });

  it("si falla la creación del faltante: propaga el error y todo va en una sola transacción (rollback)", async () => {
    tx.pending.create.mockResolvedValue({ id: "pend_3" });
    mockStock(0); // déficit 5 → intenta crear faltante
    tx.missingItem.create.mockRejectedValue(new Error("db down"));

    await expect(registerPending(baseInput)).rejects.toThrow("db down");

    // El pendiente y el faltante se intentaron dentro de la MISMA transacción;
    // al fallar el faltante, Prisma revierte la fila del pendiente. Verificamos
    // que el error no se tragó y que no hubo escrituras fuera de la transacción.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.pending.create).toHaveBeenCalledTimes(1);
    expect(tx.missingItem.create).toHaveBeenCalledTimes(1);
  });

  it("reproduce una misma clave con el mismo actor y payload sin crear otro pendiente", async () => {
    const existing = {
      id: "pend_existing",
      quantity: 5,
      inventoryReadyQuantity: 0,
      requestFingerprint: JSON.stringify({
        productId: "prod_1", manual: null, quantity: 5,
        promisedAt: "2026-06-09T14:30:00.000Z", customerName: null,
        customerPhone: null, customerAddress: null, note: null, zone: null,
        totalAmount: null, paidAmount: 0, createdById: "user_1",
      }),
    };
    prismaMock.pending.findUnique.mockResolvedValue(existing);
    prismaMock.missingItem.findFirst.mockResolvedValue(null);

    const result = await registerPending(baseInput);

    expect(result.replayed).toBe(true);
    expect(tx.pending.create).not.toHaveBeenCalled();
  });

  it("rechaza una misma clave con payload o actor distinto", async () => {
    prismaMock.pending.findUnique.mockResolvedValue({
      id: "pend_existing",
      requestFingerprint: "other-payload",
    });

    await expect(registerPending(baseInput)).rejects.toMatchObject({
      name: "Error",
      message: "idempotency key was already used for a different pending payload",
    });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("recupera el ganador de una carrera P2002 sólo cuando la clave coincide", async () => {
    const winner = {
      id: "pend_winner",
      quantity: 5,
      inventoryReadyQuantity: 0,
      requestFingerprint: JSON.stringify({
        productId: "prod_1", manual: null, quantity: 5,
        promisedAt: "2026-06-09T14:30:00.000Z", customerName: null,
        customerPhone: null, customerAddress: null, note: null, zone: null,
        totalAmount: null, paidAmount: 0, createdById: "user_1",
      }),
    };
    prismaMock.pending.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(winner);
    prismaMock.missingItem.findFirst.mockResolvedValue(null);
    tx.pending.create.mockRejectedValue({ code: "P2002" });

    const result = await registerPending(baseInput);

    expect(result).toMatchObject({ pending: { id: "pend_winner" }, replayed: true });
  });

  // ------------------------------------------------------------------------
  // Captura manual SIN presentación.
  //
  // El producto manual no se busca ni se deduplica por nombre ni por
  // presentación: SIEMPRE se crea uno nuevo, con código `MAN-` aleatorio. Por
  // eso quitar el campo no puede atar la captura a otro producto existente:
  // el único camino es el `create`, con el mismo relleno de siempre.
  // ------------------------------------------------------------------------
  it("producto manual sin presentación: nace con el relleno de siempre y sin buscar otro producto", async () => {
    const { productId: _omit, ...withoutProduct } = baseInput;
    // Intento nuevo: ninguna fila tiene todavía esta clave.
    prismaMock.pending.findUnique.mockResolvedValue(null);
    tx.product.create.mockResolvedValue({ id: "prod_manual", needsReview: true });
    tx.pending.create.mockResolvedValue({ id: "pend_m", productId: "prod_manual" });
    tx.missingItem.create.mockResolvedValue({ id: "miss_m" });
    mockStock(0);

    await registerPending({
      ...withoutProduct,
      manual: { name: "Ilana crema vaginal x 40 gr", unit: "unidad" },
    });

    expect(tx.product.create).toHaveBeenCalledTimes(1);
    expect(tx.product.create.mock.calls[0]![0].data).toMatchObject({
      name: "Ilana crema vaginal x 40 gr",
      unit: "unidad",
      needsReview: true,
      code: expect.stringMatching(/^MAN-/),
    });
    expect(tx.pending.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ productId: "prod_manual" }),
      }),
    );
  });

  // ------------------------------------------------------------------------
  // Vendedor escrito a mano (cuentas compartidas, como el mostrador).
  //
  // Es texto descriptivo y nada más: quién es el dueño del pendiente lo sigue
  // diciendo `createdById`, que viene de la sesión.
  // ------------------------------------------------------------------------
  describe("vendedor escrito a mano", () => {
    beforeEach(() => {
      // Intento nuevo: ninguna fila tiene todavía esta clave.
      prismaMock.pending.findUnique.mockResolvedValue(null);
      tx.pending.create.mockResolvedValue({ id: "pend_s" });
      mockStock(10);
    });

    it("lo guarda cuando viene, sin tocar quién creó el pendiente", async () => {
      await registerPending({ ...baseInput, manualSellerName: "Carlos Gómez" });

      expect(tx.pending.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            manualSellerName: "Carlos Gómez",
            createdById: "user_1",
          }),
        }),
      );
    });

    it("lo guarda en null cuando no viene", async () => {
      await registerPending(baseInput);

      expect(tx.pending.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ manualSellerName: null, createdById: "user_1" }),
        }),
      );
    });

    // La idempotencia existe para impedir un pendiente DUPLICADO, no para
    // juzgar el vendedor escrito: queda FUERA de la huella. Si alguien lo
    // corrige entre un intento y su reintento, el reintento sigue cayendo
    // sobre la misma fila, y el nombre se corrige desde la edición normal.
    it("NO forma parte de la huella: la huella es la misma con o sin vendedor", async () => {
      await registerPending({ ...baseInput, manualSellerName: "Carlos Gómez" });
      await registerPending({ ...baseInput, idempotencyKey: "00000000-0000-4000-8000-000000000002" });
      const [withSeller, withoutSeller] = tx.pending.create.mock.calls.map(
        (call) => call[0].data.requestFingerprint as string,
      );

      expect(withSeller).toBe(withoutSeller);
      expect(withSeller).not.toContain("manualSellerName");
      expect(withSeller).not.toContain("Carlos");
    });

    it("un reintento con la misma clave sigue sin duplicar, aunque cambie el vendedor", async () => {
      await registerPending({ ...baseInput, manualSellerName: "Carlos Gómez" });
      const stored = tx.pending.create.mock.calls[0]![0].data.requestFingerprint as string;
      tx.pending.create.mockClear();

      prismaMock.pending.findUnique.mockResolvedValue({
        id: "pend_s",
        quantity: 5,
        inventoryReadyQuantity: 5,
        requestFingerprint: stored,
      });
      prismaMock.missingItem.findFirst.mockResolvedValue(null);

      const replay = await registerPending({ ...baseInput, manualSellerName: "Otra persona" });

      expect(replay).toMatchObject({ replayed: true, pending: { id: "pend_s" } });
      expect(tx.pending.create).not.toHaveBeenCalled();
    });
  });
});

// --------------------------------------------------------------------------
// A pending that is born with stock already reserved is AVAILABLE from its
// first second. Production evidence (L2): those pendings never got an
// availability event, so neither the creator nor supervision was ever told the
// order could be invoiced. The canonical notice is the same one an inventory
// entry emits later, written in the registration transaction.
// --------------------------------------------------------------------------
describe("registerPending · availability notice at creation", () => {
  beforeEach(() => {
    // Fresh attempt: no pending owns this idempotency key yet.
    prismaMock.pending.findUnique.mockResolvedValue(null);
    tx.pending.findUnique.mockReset();
    tx.notificationOutbox.findUnique.mockResolvedValue(null);
    tx.notificationOutbox.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: "outbox-1", ...data }),
    );
  });

  // Owner reads must not leak into the suites that follow.
  afterEach(() => tx.pending.findUnique.mockReset());

  function pendingCreatedBy(id: string, createdById: string | null) {
    tx.pending.create.mockResolvedValue({ id });
    // The outbox service reads the owner from the aggregate, never from the caller.
    tx.pending.findUnique.mockResolvedValue({ id, createdById });
  }

  it("fully covered at creation enqueues the full availability notice for the creator", async () => {
    pendingCreatedBy("pend_ready", "user_1");
    mockStock(10);

    await registerPending(baseInput);

    expect(tx.notificationOutbox.create).toHaveBeenCalledTimes(1);
    expect(tx.notificationOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        recipientId: "user_1",
        eventType: "pending.availability.full",
        aggregateType: "Pending",
        aggregateId: "pend_ready",
        transitionKey: "DISPONIBLE_COMPLETO",
      }),
    });
    // Same transaction as the registration, never the global client.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("partially covered at creation enqueues the partial availability notice", async () => {
    pendingCreatedBy("pend_partial", "user_1");
    tx.missingItem.create.mockResolvedValue({ id: "miss_p", quantity: 3 });
    mockStock(2);

    await registerPending(baseInput);

    expect(tx.notificationOutbox.create).toHaveBeenCalledTimes(1);
    expect(tx.notificationOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: "pending.availability.partial",
        transitionKey: "DISPONIBLE_PARCIAL",
        aggregateId: "pend_partial",
      }),
    });
  });

  it("a ready pending without a creator registers fine and its notice reaches supervision", async () => {
    // S2: "creator and supervisors". There is no creator to notify, but
    // supervision must still learn the order can be invoiced.
    pendingCreatedBy("pend_orphan", null);
    tx.user.findMany.mockResolvedValueOnce([{ id: "sup-1" }]);
    mockStock(10);

    const result = await registerPending({ ...baseInput, createdById: undefined });

    expect(result.pending.id).toBe("pend_orphan");
    expect(tx.notificationOutbox.create).toHaveBeenCalledTimes(1);
    expect(tx.notificationOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        recipientId: "sup-1",
        eventType: "pending.availability.full",
        aggregateId: "pend_orphan",
        transitionKey: "DISPONIBLE_COMPLETO",
      }),
    });
  });

  it("a ready pending with a creator never fans out to supervision", async () => {
    pendingCreatedBy("pend_ready", "user_1");
    mockStock(10);

    await registerPending(baseInput);

    expect(tx.user.findMany).not.toHaveBeenCalled();
  });

  it("no stock at creation means no availability notice", async () => {
    pendingCreatedBy("pend_waiting", "user_1");
    tx.missingItem.create.mockResolvedValue({ id: "miss_w", quantity: 5 });
    mockStock(0);

    await registerPending(baseInput);

    expect(tx.notificationOutbox.create).not.toHaveBeenCalled();
  });

  it("a retried registration replays without enqueueing a second notice", async () => {
    prismaMock.pending.findUnique.mockResolvedValue({
      id: "pend_ready",
      quantity: 5,
      inventoryReadyQuantity: 5,
      requestFingerprint: JSON.stringify({
        productId: "prod_1", manual: null, quantity: 5,
        promisedAt: "2026-06-09T14:30:00.000Z", customerName: null,
        customerPhone: null, customerAddress: null, note: null, zone: null,
        totalAmount: null, paidAmount: 0, createdById: "user_1",
      }),
    });
    prismaMock.missingItem.findFirst.mockResolvedValue(null);

    const result = await registerPending(baseInput);

    expect(result.replayed).toBe(true);
    expect(tx.notificationOutbox.create).not.toHaveBeenCalled();
  });

  it("a notice already enqueued for the same transition is reused, not duplicated", async () => {
    pendingCreatedBy("pend_ready", "user_1");
    mockStock(10);
    // The stored fingerprint matches the canonical one, so this is a replay.
    const { fingerprintOf } = await import(
      "@/server/repositories/notification-outbox.repository"
    );
    tx.notificationOutbox.findUnique.mockResolvedValue({
      id: "outbox-existing",
      fingerprint: fingerprintOf("pending.availability.full", {
        pendingId: "pend_ready",
        availabilityStatus: "DISPONIBLE_COMPLETO",
      }),
    });

    await registerPending(baseInput);

    expect(tx.notificationOutbox.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.notificationOutbox.create).not.toHaveBeenCalled();
  });
});

// La fila que devuelve el lock, SIN volver a declararla. Antes era una copia a
// mano y ya había quedado atrás: le faltaban los estados de gestión, así que
// este doble aceptaba filas que la base no produce y rechazaba las que sí.
type PendingRow = PendingForDelivery;

function pendingForDelivery(overrides: Partial<PendingRow> = {}): PendingRow {
  return {
    id: "pend-1",
    productId: "prod-1",
    quantity: 10,
    deliveredQuantity: 0,
    status: "PENDIENTE",
    createdById: "op-1",
    inventoryReadyQuantity: 10,
    reservedInventoryQuantity: 10,
    invoicedQuantity: 10,
    customerStatus: "FACTURADO",
    cancelledQuantity: 0,
    waitlistDecision: null,
    ...overrides,
  };
}

// Dos consultas crudas distintas comparten `$queryRaw`: la fila bloqueada del
// pendiente y las reservas vivas. Se responden por SQL y no por orden de
// llamada, porque atarse al orden convierte cualquier reordenamiento futuro en
// una falla que no dice nada sobre el comportamiento.
function mockLockedPending(
  row: PendingRow | null,
  reserved = row ? Math.max(row.inventoryReadyQuantity - row.deliveredQuantity, 0) : 0,
) {
  tx.$queryRaw.mockImplementation((...args: unknown[]) => {
    const sql = lockSqlFrom(args);
    if (sql.includes("pending_inventory_reservations")) {
      return Promise.resolve(reserved > 0 ? [{ quantity: reserved }] : []);
    }
    return Promise.resolve(row ? [row] : []);
  });
  // La reserva también se CONSUME, por el cliente de Prisma. El doble tiene que
  // contar la misma historia que la suma bloqueada: si dice que hay stock y
  // después no hay nada que consumir, el invariante falla con razón.
  if (reserved > 0) {
    tx.pendingInventoryReservation.findMany.mockResolvedValue([
      { id: "res-1", pendingId: "pend-1", batchId: "batch-1", quantity: reserved },
    ]);
  } else {
    tx.pendingInventoryReservation.findMany.mockResolvedValue([]);
  }
  // Delivery subtracts the physical batch with a guarded decrement.
  tx.productBatch.updateMany.mockResolvedValue({ count: 1 });
}

// El CAS escribió la fila (caso normal, con el lock tomado).
function mockCasWrote(count: number) {
  tx.pending.updateMany.mockResolvedValue({ count });
}

describe("deliverPending", () => {
  const input = { id: "pend-1", quantity: 6, deliveredById: "op-1" };
  const now = new Date("2026-07-09T12:00:00.000Z");

  it("locks the pending row FOR UPDATE before any write", async () => {
    mockLockedPending(pendingForDelivery());
    mockCasWrote(1);

    await deliverPending(input, now);

    // Lock order: product → reservation batches → pending → reservations.
    // Reception takes product and batch before pendings, so delivery must too.
    const statements = tx.$queryRaw.mock.calls.map((call) => lockSqlFrom(call));
    const productLock = statements.findIndex((sql) => sql.includes("FROM products"));
    const batchLock = statements.findIndex((sql) => sql.includes("FROM product_batches"));
    const pendingLock = statements.findIndex(
      (sql) => sql.includes("FROM pendings") && sql.includes("FOR UPDATE"),
    );
    expect(productLock).toBeGreaterThanOrEqual(0);
    expect(batchLock).toBeGreaterThan(productLock);
    expect(pendingLock).toBeGreaterThan(batchLock);
    // Nunca `findUnique`: esa lectura no bloquea nada bajo READ COMMITTED.
    expect(tx.pending.findUnique).not.toHaveBeenCalled();
    // Y nada corre fuera de la transacción.
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.pending.updateMany).not.toHaveBeenCalled();
  });

  it("full delivery sets ENTREGADO and completedAt", async () => {
    mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
    mockCasWrote(1);

    const result = await deliverPending({ ...input, quantity: 10 }, now);

    expect(result.rejection).toBeNull();
    expect(result.pending).toEqual({
      id: "pend-1",
      status: "ENTREGADO",
      deliveredQuantity: 10,
      completedAt: now,
    });
    expect(tx.pending.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deliveredQuantity: 10,
          status: "ENTREGADO",
          completedAt: now,
        }),
      }),
    );
    expect(tx.missingItem.create).not.toHaveBeenCalled();
  });

  it("partial delivery sets PARCIAL and leaves completedAt null", async () => {
    mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
    mockCasWrote(1);

    const result = await deliverPending(input, now);

    expect(result.rejection).toBeNull();
    expect(result.pending).toEqual({
      id: "pend-1",
      status: "PARCIAL",
      deliveredQuantity: 6,
      completedAt: null,
    });
    expect(tx.missingItem.create).not.toHaveBeenCalled();
  });

  it("guards the write with a compare-and-set on the state read under the lock", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 4 }));
    mockCasWrote(1);

    await deliverPending(input, now);

    // El `where` del update repite el estado leído bajo el lock: si otra tx lo
    // cambió, la escritura no aplica en vez de pisarla.
    expect(tx.pending.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "pend-1", status: "PARCIAL", deliveredQuantity: 4 },
      }),
    );
  });

  it("two sequential partials that sum to quantity end ENTREGADO", async () => {
    // First partial: 4 of 10.
    mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
    tx.pending.updateMany.mockResolvedValueOnce({ count: 1 });
    const first = await deliverPending({ ...input, quantity: 4 }, now);
    expect(first.pending?.status).toBe("PARCIAL");

    // Second partial: remaining 6, completes the pending.
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 4 }));
    tx.pending.updateMany.mockResolvedValueOnce({ count: 1 });
    const second = await deliverPending({ ...input, quantity: 6 }, now);

    expect(second.rejection).toBeNull();
    expect(second.pending).toEqual({
      id: "pend-1",
      status: "ENTREGADO",
      deliveredQuantity: 10,
      completedAt: now,
    });
  });

  it("race: the lock returns the state a concurrent delivery already committed — over-delivery is rejected", async () => {
    // Dos operadores entregan 6 sobre un pendiente de 10. El primero confirma;
    // el segundo despierta del lock y lee `deliveredQuantity: 6`, no 0. Su
    // entrega de 6 excede lo que resta (4) y se rechaza sin escribir nada.
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 6 }));

    const result = await deliverPending(input, now);

    expect(result.rejection).toBe("EXCEEDS_REMAINING");
    expect(result.pending).toBeNull();
    expect(tx.pendingDelivery.create).not.toHaveBeenCalled();
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("over-delivery returns EXCEEDS_REMAINING and writes NOTHING", async () => {
    mockLockedPending(pendingForDelivery({ deliveredQuantity: 4 }));

    const result = await deliverPending({ ...input, quantity: 7 }, now);

    expect(result.rejection).toBe("EXCEEDS_REMAINING");
    expect(result.pending).toBeNull();
    expect(tx.pendingDelivery.create).not.toHaveBeenCalled();
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("delivering a CANCELADO pending returns ALREADY_CANCELLED and writes nothing", async () => {
    mockLockedPending(pendingForDelivery({ status: "CANCELADO" }));

    const result = await deliverPending(input, now);

    expect(result.rejection).toBe("ALREADY_CANCELLED");
    expect(result.pending).toBeNull();
    expect(tx.pendingDelivery.create).not.toHaveBeenCalled();
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("aborts the transaction when the compare-and-set writes no row", async () => {
    // Guarda de invariante: un llamador que se saltee el lock debe abortar (la
    // fila de PendingDelivery creada antes se revierte con la transacción),
    // nunca devolver una entrega que no se escribió.
    mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
    mockCasWrote(0);

    await expect(deliverPending(input, now)).rejects.toThrow(/concurrently/);
    expect(tx.pendingDelivery.create).toHaveBeenCalledTimes(1);
  });

  it("throws when the pending does not exist", async () => {
    mockLockedPending(null);

    await expect(deliverPending(input, now)).rejects.toThrow();
    expect(tx.pendingDelivery.create).not.toHaveBeenCalled();
  });

  it("runs inside a single $transaction and never touches MissingItem", async () => {
    mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
    mockCasWrote(1);

    await deliverPending(input, now);

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.missingItem.create).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Idempotencia de la entrega PARCIAL (el único caso sin protección: una
  // entrega TOTAL ya vuelve ALREADY_DELIVERED por el `status` guardado). Un
  // reenvío duplicado con la MISMA clave no debe entregar dos veces.
  //
  // UNA sola lectura alcanza acá, a diferencia de `registerPending` que
  // necesita dos (antes de escribir, y de nuevo si pierde la carrera contra el
  // índice único): el lock de fila de `lockPendingForUpdate` ya serializó a
  // TODOS los que entregan este pendiente antes de esta lectura, así que no
  // hay ninguna carrera que perder entre leer "no existe" y escribir. El
  // índice único de la columna queda como red por si un llamador futuro se
  // saltea el lock — mismo espíritu que `PendingConcurrentModificationError`.
  // -------------------------------------------------------------------------
  describe("idempotencia de la entrega parcial", () => {
    it("same key on a duplicate partial delivery: does not deliver twice, returns the current state", async () => {
      mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 4 }));
      tx.pendingDelivery.findUnique.mockResolvedValue({
        id: "del-1",
        pendingId: "pend-1",
        idempotencyKey: "attempt-1",
      });

      const result = await deliverPending({ ...input, idempotencyKey: "attempt-1" }, now);

      expect(result.rejection).toBeNull();
      expect(result.pending).toEqual({
        id: "pend-1",
        status: "PARCIAL",
        deliveredQuantity: 4,
        completedAt: null,
      });
      expect(result.replayed).toBe(true);
      expect(tx.pendingDelivery.create).not.toHaveBeenCalled();
      expect(tx.pending.updateMany).not.toHaveBeenCalled();
    });

    it("a different key on a later partial delivery is a NEW legitimate attempt: it delivers", async () => {
      mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 4 }));
      mockCasWrote(1);
      tx.pendingDelivery.findUnique.mockResolvedValue(null);

      const result = await deliverPending(
        { ...input, quantity: 6, idempotencyKey: "attempt-2" },
        now,
      );

      expect(result.rejection).toBeNull();
      expect(result.replayed).toBeUndefined();
      expect(result.pending).toEqual({
        id: "pend-1",
        status: "ENTREGADO",
        deliveredQuantity: 10,
        completedAt: now,
      });
      expect(tx.pendingDelivery.create).toHaveBeenCalledTimes(1);
    });

    it("passes the idempotency key through to the delivery row", async () => {
      mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
      mockCasWrote(1);
      tx.pendingDelivery.findUnique.mockResolvedValue(null);

      await deliverPending({ ...input, idempotencyKey: "attempt-3" }, now);

      expect(tx.pendingDelivery.create).toHaveBeenCalledWith({
        data: {
          pendingId: "pend-1",
          quantity: 6,
          deliveredById: "op-1",
          idempotencyKey: "attempt-3",
        },
      });
    });

    it("without a key, behaves exactly as before: no lookup, always delivers", async () => {
      mockLockedPending(pendingForDelivery({ deliveredQuantity: 0 }));
      mockCasWrote(1);

      const result = await deliverPending(input, now);

      expect(tx.pendingDelivery.findUnique).not.toHaveBeenCalled();
      expect(tx.pendingDelivery.create).toHaveBeenCalledTimes(1);
      expect(result.replayed).toBeUndefined();
    });
  });
});

describe("cancelPendingCommitment", () => {
  const now = new Date("2026-07-09T12:00:00.000Z");

  it("takes the same row lock as deliverPending and writes only with the tx client", async () => {
    mockLockedPending(pendingForDelivery({ status: "PENDIENTE" }));
    mockCasWrote(1);

    await cancelPendingCommitment({ id: "pend-1", cancelledById: "sup-1", canManageAll: true }, now);

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    // El mismo `FOR UPDATE` sobre `pendings`: entregar y cancelar se serializan
    // sobre la misma fila, así que no pueden pisarse.
    expect(lockSqlFrom(tx.$queryRaw.mock.calls[0]!)).toContain("FOR UPDATE");
    expect(tx.pending.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.pending.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.pending.updateMany).not.toHaveBeenCalled();
  });

  it("cancels an open pending and sets cancelledAt/cancelledById/cancelReason", async () => {
    mockLockedPending(pendingForDelivery({ status: "PENDIENTE" }));
    mockCasWrote(1);

    const result = await cancelPendingCommitment(
      { id: "pend-1", cancelledById: "sup-1", reason: "Cliente desistió", canManageAll: true },
      now,
    );

    expect(result.rejection).toBeNull();
    expect(result.pending).toEqual({
      id: "pend-1",
      status: "CANCELADO",
      cancelledAt: now,
    });
    expect(tx.pending.updateMany).toHaveBeenCalledWith({
      // CAS sobre el estado leído bajo el lock.
      where: { id: "pend-1", status: "PENDIENTE" },
      data: {
        status: "CANCELADO",
        cancelledAt: now,
        cancelledById: "sup-1",
        cancelReason: "Cliente desistió",
      },
    });
  });

  it("libera el compromiso y cancela el faltante, sin inventar stock", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 4 }));
    mockCasWrote(1);
    tx.pendingInventoryReservation.findMany.mockResolvedValue([
      { id: "reservation-1", batchId: "batch-a", quantity: 2 },
      { id: "reservation-2", batchId: "batch-b", quantity: 4 },
    ]);

    await cancelPendingCommitment({ id: "pend-1", cancelledById: "sup-1", canManageAll: true }, now);

    // Cancelar libera unidades que quedan disponibles para otro cliente, pero
    // esas unidades nunca salieron del lote: sumarlas de vuelta inventaría
    // mercancía que jamás estuvo en la estantería.
    expect(tx.productBatch.update).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.deleteMany).toHaveBeenCalledWith({ where: { pendingId: "pend-1" } });
    expect(tx.missingItem.updateMany).toHaveBeenCalledWith({
      where: { originId: "pend-1", status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
      data: { status: "CANCELADO" },
    });
  });

  it("rejects cancelling an ENTREGADO pending", async () => {
    mockLockedPending(pendingForDelivery({ status: "ENTREGADO" }));

    const result = await cancelPendingCommitment({ id: "pend-1", cancelledById: "sup-1", canManageAll: true }, now);

    expect(result.rejection).toBe("ALREADY_DELIVERED");
    expect(result.pending).toBeNull();
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("rejects cancelling an already CANCELADO pending", async () => {
    mockLockedPending(pendingForDelivery({ status: "CANCELADO" }));

    const result = await cancelPendingCommitment({ id: "pend-1", cancelledById: "sup-1", canManageAll: true }, now);

    expect(result.rejection).toBe("ALREADY_CANCELLED");
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("aborts the transaction when the compare-and-set writes no row", async () => {
    mockLockedPending(pendingForDelivery({ status: "PENDIENTE" }));
    mockCasWrote(0);

    await expect(
      cancelPendingCommitment({ id: "pend-1", cancelledById: "sup-1", canManageAll: true }, now),
    ).rejects.toThrow(/concurrently/);
  });

  it("throws when the pending does not exist", async () => {
    mockLockedPending(null);

    await expect(
      cancelPendingCommitment({ id: "missing", cancelledById: "sup-1", canManageAll: true }, now),
    ).rejects.toThrow();
  });

  it("race: a concurrent delivery completed the pending — cancel rejects ALREADY_DELIVERED and never writes", async () => {
    // La segunda transacción espera en el `FOR UPDATE` y, al despertar, lee el
    // ENTREGADO que la entrega concurrente acaba de confirmar. Sin el lock
    // habría leído PARCIAL y cancelado una entrega ya cumplida.
    mockLockedPending(pendingForDelivery({ status: "ENTREGADO", deliveredQuantity: 10 }));

    const result = await cancelPendingCommitment({ id: "pend-1", cancelledById: "sup-1", canManageAll: true }, now);

    expect(result.rejection).toBe("ALREADY_DELIVERED");
    expect(result.pending).toBeNull();
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });
});

describe("getPendings · scope", () => {
  // `identityViewer` es del service (minimización de PII por fila) y no debe
  // filtrarse al repositorio; `scope` sí tiene que llegar entero.
  it("forwards the scope to the repository without leaking the identity viewer", async () => {
    repo.listPendings.mockResolvedValue({ items: [], nextCursor: null });

    await getPendings({ identityViewer: FOREIGN_VIEWER, scope: "history" });

    expect(repo.listPendings).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "history" }),
    );
    expect(repo.listPendings.mock.calls[0]![0]).not.toHaveProperty("identityViewer");
  });

  it("leaves the scope undefined when the caller does not ask for history", async () => {
    repo.listPendings.mockResolvedValue({ items: [], nextCursor: null });

    await getPendings({ identityViewer: FULL_VIEWER });

    expect(repo.listPendings.mock.calls[0]![0].scope).toBeUndefined();
  });
});

describe("getPendings", () => {
  // Gerencia, 2026-10-22: «el permiso es para todos». Un vendedor mirando la
  // fila de un compañero recibe el cliente completo —nombre, teléfono y
  // dirección—, que es con lo que se llama cuando llega la mercadería.
  it("entrega la identidad de una fila ajena tal cual la trajo el repositorio", async () => {
    const row = pendingRow();
    repo.listPendings.mockResolvedValue({ items: [row], nextCursor: null });

    const result = await getPendings({ identityViewer: FOREIGN_VIEWER });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.customerName).toBe("Juan Pérez");
    expect(result.items[0]!.customerPhone).toBe("3001234567");
    expect(result.items[0]!.customerAddress).toBe("Calle 10 #43-20");
    expect(result.items[0]).toEqual(row);
  });

  it("returns customerName verbatim for a viewer with canViewCustomerIdentity", async () => {
    const row = pendingRow();
    repo.listPendings.mockResolvedValue({ items: [row], nextCursor: null });

    const result = await getPendings({ identityViewer: FULL_VIEWER });

    expect(result.items[0]!.customerName).toBe("Juan Pérez");
    expect(result.items[0]).toEqual(row);
  });

  it("does not mutate the repository row in place when minimizing", async () => {
    const row = pendingRow();
    repo.listPendings.mockResolvedValue({ items: [row], nextCursor: null });

    await getPendings({ identityViewer: FOREIGN_VIEWER });

    // The object handed back by the mocked repo must still hold the
    // original customerName — the service must return NEW objects.
    expect(row.customerName).toBe("Juan Pérez");
  });

  it("passes items with no customer identity through unchanged for both viewers", async () => {
    const row = pendingRow({ customerName: null, customerPhone: null, customerAddress: null });
    repo.listPendings.mockResolvedValue({ items: [row], nextCursor: null });

    const resultDenied = await getPendings({ identityViewer: FOREIGN_VIEWER });
    expect(resultDenied.items[0]).toEqual(row);

    const resultAllowed = await getPendings({ identityViewer: FULL_VIEWER });
    expect(resultAllowed.items[0]).toEqual(row);
  });

  it("forwards cursor/take to listPendings and passes nextCursor through unchanged", async () => {
    const row = pendingRow();
    repo.listPendings.mockResolvedValue({ items: [row], nextCursor: "cursor-abc" });

    const result = await getPendings({
      cursor: "cursor-in",
      take: 20,
      identityViewer: FULL_VIEWER,
    });

    expect(repo.listPendings).toHaveBeenCalledWith({
      cursor: "cursor-in",
      take: 20,
    });
    expect(result.nextCursor).toBe("cursor-abc");
  });
});

// --------------------------------------------------------------------------
// Identidad del cliente, fila por fila (gerencia, 2026-09-30).
//
// Todos leen la cola entera, así que la identidad ya no puede decidirse por
// pantalla: se ve si el rol tiene `canViewCustomerIdentity` o si la fila es
// propia. Lo que viaja al navegador es lo que devuelve el service, así que es
// acá donde tiene que faltar la identidad ajena.
// --------------------------------------------------------------------------
describe("identidad del cliente por fila", () => {
  const own = (viewerId: string) =>
    pendingRow({ id: "own", createdBy: { id: viewerId, name: "Yo" } });
  const foreign = pendingRow({
    id: "foreign",
    createdBy: { id: "otro", name: "Otro" },
    note: "llamar después de las 5",
    managementObservation: "cliente frecuente",
  });
  const ownerless = pendingRow({ id: "ownerless", createdBy: null });

  // Los CINCO roles, incluidos mostrador y bodega. La fila propia, la ajena y
  // la huérfana —un pendiente cuyo creador ya no resuelve— llegan iguales: con
  // la capability puesta, de quién sea la fila deja de cambiar lo que se ve.
  it.each(["SUPERADMIN", "ADMIN", "SUPERVISOR", "OPERADOR", "BODEGA"] as const)(
    "%s ve la identidad de cualquier fila; nota y observación quedan (P1)",
    async (role) => {
      repo.listPendings.mockResolvedValue({
        items: [own("me"), foreign, ownerless],
        nextCursor: "next",
      });

      const result = await getPendings({ identityViewer: { role, userId: "me" } });
      const [mine, theirs, orphan] = result.items;

      expect(mine!.customerName).toBe("Juan Pérez");
      expect(mine!.customerPhone).toBe("3001234567");
      expect(mine!.customerAddress).toBe("Calle 10 #43-20");
      // La fila ajena llega SIN recortar, que es el reporte del 2026-10-22.
      expect(theirs).toEqual(foreign);
      expect(theirs!.customerName).toBe("Juan Pérez");
      expect(theirs!.customerPhone).toBe("3001234567");
      // P1: el texto libre operativo lo ve todo el personal interno.
      expect(theirs!.note).toBe("llamar después de las 5");
      expect(theirs!.managementObservation).toBe("cliente frecuente");
      // Una fila sin dueño resoluble tampoco se recorta: la capability manda,
      // no la propiedad. Antes era el caso que se perdía para todos.
      expect(orphan!.customerName).toBe("Juan Pérez");
      // Paginar nunca dependió de esto y sigue sin depender.
      expect(result.nextCursor).toBe("next");
    },
  );

  it("la lectura global no le agrega filtro de dueño al repositorio", async () => {
    repo.listPendings.mockResolvedValue({ items: [], nextCursor: null });

    await getPendings({
      identityViewer: { role: "OPERADOR", userId: "me" },
      axes: { customer: "POR_CONTACTAR" },
      cursor: "c-1",
    });

    expect(repo.listPendings).toHaveBeenCalledWith({
      axes: { customer: "POR_CONTACTAR" },
      cursor: "c-1",
    });
  });

  // La búsqueda por id pasa por el MISMO helper que el listado. Que lo pruebe
  // aparte no es duplicar: es el camino que toma el enlace de un aviso de
  // llegada hacia un pendiente que quedó fuera de la página cargada, y ahí el
  // dato del cliente es justamente el que se vino a buscar.
  it("la fila buscada por id sigue la misma regla que el listado", async () => {
    repo.findPendingInView.mockResolvedValue(foreign);

    const theirs = await getPendingInView({
      id: "foreign",
      identityViewer: { role: "BODEGA", userId: "me" },
    });
    expect(theirs!.customerName).toBe("Juan Pérez");
    expect(theirs!.customerPhone).toBe("3001234567");
    expect(theirs!.note).toBe("llamar después de las 5");

    repo.findPendingInView.mockResolvedValue(own("me"));
    const mine = await getPendingInView({
      id: "own",
      identityViewer: { role: "BODEGA", userId: "me" },
    });
    expect(mine!.customerName).toBe("Juan Pérez");
  });

  it("los urgentes del dashboard siguen la misma regla", async () => {
    repo.countOpenPendings.mockResolvedValue(2);
    repo.countOverduePendings.mockResolvedValue(0);
    repo.countUpcomingPendings.mockResolvedValue(0);
    repo.listUrgentPendings.mockResolvedValue([own("me"), foreign]);

    const result = await getPendingDashboard({
      identityViewer: { role: "OPERADOR", userId: "me" },
      now: new Date("2026-07-09T10:00:00.000Z"),
    });

    expect(result.urgent[0]!.customerName).toBe("Juan Pérez");
    expect(result.urgent[1]!.customerName).toBe("Juan Pérez");
    expect(result.urgent[1]!.customerPhone).toBe("3001234567");
  });
});

describe("getPendingDashboard", () => {
  const now = new Date("2026-07-09T10:00:00.000Z");

  beforeEach(() => {
    repo.countOpenPendings.mockResolvedValue(4);
    repo.countOverduePendings.mockResolvedValue(1);
    repo.countUpcomingPendings.mockResolvedValue(2);
  });

  // Los contadores nunca dependieron de la identidad y siguen sin depender:
  // cuentan filas, no clientes. Se afirman junto al cambio para que una
  // minimización mal puesta no pueda alterarlos sin que un test lo diga.
  it("entrega la identidad en `urgent` sin tocar los contadores", async () => {
    const row = pendingRow();
    repo.listUrgentPendings.mockResolvedValue([row]);

    const result = await getPendingDashboard({ identityViewer: FOREIGN_VIEWER, now });

    expect(result.urgent[0]!.customerName).toBe("Juan Pérez");
    expect(result.urgent[0]).toEqual(row);
    expect(result.openCount).toBe(4);
    expect(result.overdueCount).toBe(1);
    expect(result.upcomingCount).toBe(2);
  });

  it("keeps customerName verbatim in `urgent` for a viewer with canViewCustomerIdentity", async () => {
    const row = pendingRow();
    repo.listUrgentPendings.mockResolvedValue([row]);

    const result = await getPendingDashboard({ identityViewer: FULL_VIEWER, now });

    expect(result.urgent[0]!.customerName).toBe("Juan Pérez");
    expect(result.urgent[0]).toEqual(row);
  });

  it("does not mutate the repository row in place when minimizing", async () => {
    const row = pendingRow();
    repo.listUrgentPendings.mockResolvedValue([row]);

    await getPendingDashboard({ identityViewer: FOREIGN_VIEWER, now });

    expect(row.customerName).toBe("Juan Pérez");
  });

  it("passes items with no customer identity through unchanged for both viewers", async () => {
    const row = pendingRow({ customerName: null, customerPhone: null, customerAddress: null });
    repo.listUrgentPendings.mockResolvedValue([row]);

    const resultDenied = await getPendingDashboard({
      identityViewer: FOREIGN_VIEWER,
      now,
    });
    expect(resultDenied.urgent[0]).toEqual(row);

    const resultAllowed = await getPendingDashboard({
      identityViewer: FULL_VIEWER,
      now,
    });
    expect(resultAllowed.urgent[0]).toEqual(row);
  });

  it("forwards `now` verbatim to countOverduePendings and countUpcomingPendings", async () => {
    repo.listUrgentPendings.mockResolvedValue([]);

    await getPendingDashboard({ identityViewer: FULL_VIEWER, now });

    // Exact reference/value check: a stray `new Date()` inside the service
    // would not equal the injected `now` and must fail this assertion.
    expect(repo.countOverduePendings).toHaveBeenCalledWith(now, undefined);
    expect(repo.countUpcomingPendings).toHaveBeenCalledWith(now, undefined);
  });

  it("scopes every dashboard query to the owner for an OPERADOR", async () => {
    repo.listUrgentPendings.mockResolvedValue([]);
    await getPendingDashboard({ identityViewer: FULL_VIEWER, now, scope: "owner", ownerId: "seller-1" });
    expect(repo.countOpenPendings).toHaveBeenCalledWith("seller-1");
    expect(repo.countOverduePendings).toHaveBeenCalledWith(now, "seller-1");
    expect(repo.countUpcomingPendings).toHaveBeenCalledWith(now, "seller-1");
    expect(repo.listUrgentPendings).toHaveBeenCalledWith(5, "seller-1");
  });
});

describe("customer lifecycle ownership and incremental invoice", () => {
  const now = new Date("2026-07-09T12:00:00.000Z");

  it("fails closed for legacy ownerless Pending unless the actor is global", async () => {
    mockLockedPending(pendingForDelivery({ createdById: null }));
    await expect(contactPending({ id: "pend-1", actorId: "op-1" }, now)).resolves.toBe("NOT_OWNER");
  });

  it("does not regress FACTURADO to CONTACTADO", async () => {
    mockLockedPending(pendingForDelivery({ customerStatus: "FACTURADO" }));
    await expect(contactPending({ id: "pend-1", actorId: "op-1" }, now)).resolves.toBe("NOT_CONTACTABLE");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------
  // FACTURAR. Dos ejes independientes y los dos obligatorios: el ALCANCE
  // (sobre qué filas puede este actor) y el STOCK (cuánto llegó de verdad).
  // Antes no había ninguno de los dos: cualquier rol con la capacidad
  // facturaba, y facturaba aunque bodega no hubiera recibido una sola unidad.
  // ------------------------------------------------------------------

  it("factura lo que ya llegó y quedaba por facturar", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 6, inventoryReadyQuantity: 10, invoicedQuantity: 6, customerStatus: "FACTURADO" }));
    await expect(invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 4, expectedInvoicedQuantity: 6 }, now)).resolves.toEqual({ mode: "NORMAL" });
    expect(tx.pending.update).toHaveBeenCalledWith({ where: { id: "pend-1" }, data: expect.objectContaining({ customerStatus: "FACTURADO", invoicedQuantity: 10 }) });
  });

  // El defecto que reportó gerencia el 2026-10-04: el botón "Facturar" aparecía
  // sobre pendientes sin una sola unidad en bodega. La regla la aplica el
  // service, no la pantalla, así que invocar la acción directo tampoco pasa.
  it("no factura sin mercadería cargada", async () => {
    mockLockedPending(
      pendingForDelivery({ customerStatus: "POR_CONTACTAR", inventoryReadyQuantity: 0, invoicedQuantity: 0, quantity: 10 }),
    );

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 10, expectedInvoicedQuantity: 0 }, now),
    ).resolves.toBe("NO_STOCK");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  it("no factura más de lo que llegó, aunque el cliente haya pedido más", async () => {
    mockLockedPending(
      pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 3, invoicedQuantity: 0 }),
    );

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 4, expectedInvoicedQuantity: 0 }, now),
    ).resolves.toBe("NO_STOCK");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  it("factura parcial hasta el tope de lo que llegó", async () => {
    mockLockedPending(
      pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 3, invoicedQuantity: 0 }),
    );

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 3, expectedInvoicedQuantity: 0 }, now),
    ).resolves.toEqual({ mode: "NORMAL" });
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: expect.objectContaining({ invoicedQuantity: 3 }),
    });
  });

  // Sin cantidad explícita se factura el MENOR de los dos techos, no todo lo
  // que el cliente pidió: si llegaron 3 de 10, se facturan 3.
  it("sin cantidad explícita factura lo facturable, no lo pedido", async () => {
    mockLockedPending(
      pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 3, invoicedQuantity: 0 }),
    );

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", expectedInvoicedQuantity: 0 }, now),
    ).resolves.toEqual({ mode: "NORMAL" });
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: expect.objectContaining({ invoicedQuantity: 3 }),
    });
  });

  it("no deja facturar más de lo que el cliente pidió", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 10, invoicedQuantity: 8 }));

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 5, expectedInvoicedQuantity: 8 }, now),
    ).resolves.toBe("INVALID_QUANTITY");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  it("no factura un pendiente ya cerrado", async () => {
    mockLockedPending(pendingForDelivery({ customerStatus: "CANCELADO" }));

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 1, expectedInvoicedQuantity: 10 }, now),
    ).resolves.toBe("ALREADY_TERMINAL");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  // ALCANCE PROPIO: el vendedor y la bodega solo sobre lo suyo.
  it("con alcance propio rechaza el pendiente ajeno", async () => {
    mockLockedPending(pendingForDelivery({ createdById: "otro-vendedor", inventoryReadyQuantity: 10 }));

    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "own", quantity: 1, expectedInvoicedQuantity: 10 }, now),
    ).resolves.toBe("NOT_OWNER");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  // ALCANCE GLOBAL: gerencia y supervisión facturan el pendiente de cualquiera,
  // y quedan registradas como el actor que facturó. Es el caso del reporte de
  // Daniel: Garzón (SUPERVISOR) sobre un pendiente que cargó otra persona.
  it("con alcance global factura el pendiente de otro y queda como actor", async () => {
    mockLockedPending(
      pendingForDelivery({ createdById: "otro-vendedor", quantity: 5, inventoryReadyQuantity: 5, invoicedQuantity: 0 }),
    );

    await expect(
      invoicePending({ id: "pend-1", actorId: "supervisor-1", scope: "all", quantity: 5, expectedInvoicedQuantity: 0 }, now),
    ).resolves.toEqual({ mode: "NORMAL" });
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: expect.objectContaining({ invoicedQuantity: 5, invoicedById: "supervisor-1" }),
    });
  });

  // El alcance global NO saltea el stock: la autoridad dice sobre qué filas, no
  // sobre mercadería que no existe.
  it("el alcance global tampoco factura sin stock", async () => {
    mockLockedPending(
      pendingForDelivery({ createdById: "otro-vendedor", quantity: 5, inventoryReadyQuantity: 0 }),
    );

    await expect(
      invoicePending({ id: "pend-1", actorId: "supervisor-1", scope: "all", quantity: 1, expectedInvoicedQuantity: 10 }, now),
    ).resolves.toBe("NO_STOCK");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  // SIN AUTORIDAD: se rechaza antes de tocar la base. Ni siquiera se toma el
  // lock de la fila, porque no hay nada que decidir.
  it("sin autoridad no factura ni el pendiente propio", async () => {
    await expect(
      invoicePending({ id: "pend-1", actorId: "op-1", scope: "none", quantity: 1, expectedInvoicedQuantity: 0 }, now),
    ).resolves.toBe("NOT_AUTHORIZED");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------
// U5 — facturación EXCEPCIONAL sin stock, y el token de concurrencia.
//
// El token (`expectedInvoicedQuantity`) es lo facturado que la persona vio. Si
// bajo el lock ya no coincide, el intento es viejo: un doble clic o un
// reintento factura una sola vez. NO es autorización: alcance y capacidad
// siguen decidiendo solos.
//
// La excepción solo existe con la marca explícita y solo para lo que excede el
// stock facturable. Deja su propia auditoría ADENTRO de la transacción.
// --------------------------------------------------------------------------
describe("invoicePending · U5 sin stock y token", () => {
  const now = new Date("2026-09-14T12:00:00.000Z");

  function writeAuditMock() {
    return vi.fn().mockResolvedValue(undefined);
  }

  function expectNoStockWrites() {
    expect(tx.productBatch.update).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.upsert).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.update).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.delete).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.deleteMany).not.toHaveBeenCalled();
    expect(tx.pendingDelivery.create).not.toHaveBeenCalled();
  }

  it("un token viejo se rechaza como STALE sin escribir nada", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 10, invoicedQuantity: 3, customerStatus: "FACTURADO" }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 2, expectedInvoicedQuantity: 0, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toBe("STALE");
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("sin la marca, pasar el stock sigue siendo NO_STOCK", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 3, invoicedQuantity: 0, customerStatus: "POR_CONTACTAR" }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 5, expectedInvoicedQuantity: 0, allowWithoutStock: false },
        now,
        { writeAudit },
      ),
    ).resolves.toBe("NO_STOCK");
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("con la marca factura sin stock hasta el saldo y audita en la transacción", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 0, invoicedQuantity: 0, customerStatus: "POR_CONTACTAR" }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 10, expectedInvoicedQuantity: 0, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toEqual({ mode: "WITHOUT_STOCK" });

    // La MISMA escritura que una factura normal: cuatro campos, nada más.
    expect(tx.pending.update).toHaveBeenCalledTimes(1);
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: {
        customerStatus: "FACTURADO",
        invoicedQuantity: 10,
        invoicedAt: now,
        invoicedById: "op-1",
      },
    });
    expectNoStockWrites();
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(tx, {
      action: AUDIT_ACTIONS.PENDING_INVOICED_WITHOUT_STOCK,
      module: AUDIT_MODULES.PENDIENTES,
      entity: "Pending",
      entityId: "pend-1",
      result: "SUCCESS",
      after: {
        invoicedQuantity: 10,
        stockAtInvoice: 0,
        totalInvoicedQuantity: 10,
        customerStatus: "FACTURADO",
      },
      context: { userId: "op-1" },
    });
  });

  it("con stock parcial registra cuánto había al facturar", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 7, invoicedQuantity: 4, customerStatus: "FACTURADO" }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 6, expectedInvoicedQuantity: 4, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toEqual({ mode: "WITHOUT_STOCK" });
    expect(writeAudit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        after: { invoicedQuantity: 6, stockAtInvoice: 3, totalInvoicedQuantity: 10, customerStatus: "FACTURADO" },
      }),
    );
  });

  it("con la marca, por encima del saldo es INVALID_QUANTITY", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 0, invoicedQuantity: 0, customerStatus: "POR_CONTACTAR" }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 11, expectedInvoicedQuantity: 0, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toBe("INVALID_QUANTITY");
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("con la marca pero stock suficiente es una factura normal", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 10, invoicedQuantity: 0, customerStatus: "POR_CONTACTAR" }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 3, expectedInvoicedQuantity: 0, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toEqual({ mode: "NORMAL" });
    expect(tx.pending.update).toHaveBeenCalledTimes(1);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("NOT_OWNER gana con la marca y con un token viejo", async () => {
    mockLockedPending(pendingForDelivery({ createdById: "otro-vendedor", quantity: 10, inventoryReadyQuantity: 0, invoicedQuantity: 0 }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 1, expectedInvoicedQuantity: 9, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toBe("NOT_OWNER");
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("ALREADY_TERMINAL gana con la marca y con un token viejo", async () => {
    mockLockedPending(pendingForDelivery({ customerStatus: "ENTREGADO", quantity: 10, inventoryReadyQuantity: 0, invoicedQuantity: 0 }));
    const writeAudit = writeAuditMock();

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 1, expectedInvoicedQuantity: 9, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).resolves.toBe("ALREADY_TERMINAL");
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  // La auditoría va adentro de la transacción: si no se puede escribir, la
  // factura no puede quedar. El doble de `$transaction` re-propaga el error
  // igual que la transacción real, que además revierte la fila.
  it("si la auditoría transaccional falla, la llamada entera falla", async () => {
    mockLockedPending(pendingForDelivery({ quantity: 10, inventoryReadyQuantity: 0, invoicedQuantity: 0, customerStatus: "POR_CONTACTAR" }));
    const writeAudit = vi.fn().mockRejectedValue(new Error("audit unavailable"));

    await expect(
      invoicePending(
        { id: "pend-1", actorId: "op-1", scope: "own", quantity: 4, expectedInvoicedQuantity: 0, allowWithoutStock: true },
        now,
        { writeAudit },
      ),
    ).rejects.toThrow("audit unavailable");
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("setPendingManagementStatus", () => {
  it("delega el compare-and-set con los estados elegibles de gestión", async () => {
    repo.updatePendingManagementStatus.mockResolvedValue(1);

    await setPendingManagementStatus({ id: "pend-1", status: "SOLICITADO" });

    expect(repo.updatePendingManagementStatus).toHaveBeenCalledWith({
      id: "pend-1", purchaseStatus: "SOLICITADO", expectedPurchaseStatus: undefined,
    });
  });

  it("forwards expectedStatus=PENDIENTE to the repository CAS", async () => {
    repo.updatePendingManagementStatus.mockResolvedValue(1);

    await setPendingManagementStatus({
      id: "pend-1",
      status: "SOLICITADO",
      expectedStatus: "PENDIENTE",
    });

    expect(repo.updatePendingManagementStatus).toHaveBeenCalledWith(
      expect.objectContaining({ expectedPurchaseStatus: "POR_PEDIR" }),
    );
  });

  it("devuelve el pendiente actualizado cuando el CAS escribe una fila", async () => {
    repo.updatePendingManagementStatus.mockResolvedValue(1);

    const result = await setPendingManagementStatus({
      id: "pend-1",
      status: "COTIZANDO",
    });

    expect(result).toEqual({
      pending: { id: "pend-1", status: "COTIZANDO" },
      rejection: null,
    });
  });

  // count 0 = no existe o ya entró a entrega/terminal: rechazo, no error.
  it("rechaza con NOT_ELIGIBLE cuando el CAS no escribe (no elegible)", async () => {
    repo.updatePendingManagementStatus.mockResolvedValue(0);

    const result = await setPendingManagementStatus({
      id: "pend-entregado",
      status: "AGOTADO",
    });

    expect(result).toEqual({ pending: null, rejection: "NOT_ELIGIBLE" });
  });

  // AGOTADO es una señal, no una cancelación: nunca escribe CANCELADO.
  it("marcar AGOTADO fija ese estado, no CANCELADO", async () => {
    repo.updatePendingManagementStatus.mockResolvedValue(1);

    const result = await setPendingManagementStatus({
      id: "pend-1",
      status: "AGOTADO",
    });

    expect(result.pending?.status).toBe("AGOTADO");
  });
});

// --------------------------------------------------------------------------
// Llegó solo una parte: el vendedor entrega lo que hay y pregunta. Las tres
// respuestas ya existían en la operación —dos son las notas que el vendedor
// escribe hoy en su tabla ("cliente espera", "va con pedido")—.
// --------------------------------------------------------------------------
describe("resolveWaitlistDecision", () => {
  const now = new Date("2026-07-09T12:00:00.000Z");

  it("si el cliente espera, deja la nota y NO cierra el pendiente", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", quantity: 5, deliveredQuantity: 3 }));
    tx.pending.findUnique.mockResolvedValue({ note: null });

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "espera", actorId: "op-1" }, now),
    ).resolves.toBeNull();

    // La decisión se PERSISTE, no solo su nota: sin esto la fila no sabía que
    // ya se había respondido y volvía a preguntar para siempre.
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: {
        note: "Cliente espera los 2 restantes",
        waitlistDecision: "ESPERA",
        waitlistDecisionAt: now,
      },
    });
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("conserva la nota que el vendedor ya había escrito", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", quantity: 5, deliveredQuantity: 3 }));
    tx.pending.findUnique.mockResolvedValue({ note: "Va con pedido" });

    await resolveWaitlistDecision({ id: "pend-1", decision: "va_con_pedido", actorId: "op-1" }, now);

    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: {
        note: "Va con pedido · Los 2 restantes van con otro pedido",
        waitlistDecision: "VA_CON_PEDIDO",
        waitlistDecisionAt: now,
      },
    });
  });

  // T2.2b (actualización intencional): antes de la ecuación terminal este test
  // esperaba status ENTREGADO — el cierre parcial se disfrazaba de entrega
  // completa y la única huella de lo no entregado era texto en cancelReason.
  // Ahora espera el estado propio y la cantidad cancelada.
  it("si no los espera, cierra como CLOSED_PARTIAL y libera la necesidad de compra", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", quantity: 5, deliveredQuantity: 3 }));
    mockCasWrote(1);

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "cerrar", actorId: "op-1" }, now),
    ).resolves.toBeNull();

    expect(tx.pending.updateMany).toHaveBeenCalledWith({
      where: { id: "pend-1", status: "PARCIAL" },
      data: expect.objectContaining({
        status: "CLOSED_PARTIAL",
        customerStatus: "ENTREGADO",
        // 5 pedidos, 3 entregados => 2 cancelados: la ecuación cierra.
        cancelledQuantity: 2,
      }),
    });
    expect(tx.missingItem.updateMany).toHaveBeenCalledWith({
      where: { originId: "pend-1", status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
      data: { status: "CANCELADO" },
    });
  });

  it("no resuelve un pendiente sin entrega parcial", async () => {
    mockLockedPending(pendingForDelivery({ status: "PENDIENTE" }));

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "cerrar", actorId: "op-1" }, now),
    ).resolves.toBe("NOT_PARTIAL");
  });

  it("rechaza resolver un pendiente ajeno", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", createdById: "otro" }));

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "espera", actorId: "op-1" }, now),
    ).resolves.toBe("NOT_OWNER");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  // El caso que la guarda vieja dejaba afuera, y que es el MÁS COMÚN de la
  // operación: no llegó nada y el cliente igual acepta esperarlo. Ahí nace la
  // lista de espera. La guarda anterior exigía una entrega parcial, así que
  // este cliente no tenía dónde quedar registrado.
  it("registra que el cliente espera un pendiente del que no llegó nada", async () => {
    mockLockedPending(
      pendingForDelivery({ status: "PENDIENTE", quantity: 4, deliveredQuantity: 0 }),
    );
    tx.pending.findUnique.mockResolvedValue({ note: null });

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "espera", actorId: "op-1" }, now),
    ).resolves.toBeNull();

    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: {
        // Sin entrega no hay "restantes": lo que espera es el pedido entero.
        note: "Cliente espera los 4",
        waitlistDecision: "ESPERA",
        waitlistDecisionAt: now,
      },
    });
    // El pendiente NO se mueve ni cambia de estado: sigue en su cola, y ahora
    // además aparece en la lista de espera. La lista es una vista filtrada
    // sobre estas mismas filas, no una cola aparte.
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });

  it("también lo registra sobre un pendiente en gestión de compras", async () => {
    mockLockedPending(pendingForDelivery({ status: "COTIZANDO", quantity: 2 }));
    tx.pending.findUnique.mockResolvedValue({ note: null });

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "va_con_pedido", actorId: "op-1" }, now),
    ).resolves.toBeNull();
  });

  // AGOTADO no se consigue: poner a ese cliente a esperar sería prometerle algo
  // que ya sabemos que no llega. Su salida es que el vendedor le avise.
  it("no deja registrar espera sobre un pendiente AGOTADO", async () => {
    mockLockedPending(pendingForDelivery({ status: "AGOTADO" }));

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "espera", actorId: "op-1" }, now),
    ).resolves.toBe("NOT_WAITING");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  // La lista deja de ofrecer el gesto en cuanto hay respuesta, pero una guarda
  // de pantalla no es una guarda: dos pestañas abiertas pisaban la respuesta
  // anterior y volvían a concatenar la nota.
  it("no deja responder dos veces", async () => {
    mockLockedPending(
      pendingForDelivery({ status: "PENDIENTE", waitlistDecision: "ESPERA" }),
    );

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "va_con_pedido", actorId: "op-1" }, now),
    ).resolves.toBe("ALREADY_DECIDED");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });

  it("no deja registrar espera si no falta nada por entregar", async () => {
    mockLockedPending(
      pendingForDelivery({ status: "PARCIAL", quantity: 3, deliveredQuantity: 3 }),
    );

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "espera", actorId: "op-1" }, now),
    ).resolves.toBe("NOTHING_PENDING");
    expect(tx.pending.update).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------
// T2.2b — Ecuación terminal del cierre parcial.
//
// Hoy un pendiente de 10 del que salieron 3 y cuyo resto el cliente no espera
// se cierra como ENTREGADO. La base afirma que se entregó, y lo único que dice
// que faltaron 7 es un texto libre en `cancelReason`.
//
// Eso no es un detalle cosmético: cualquier lectura que cuente entregados —la
// revisión de pendientes, los reportes, la conciliación— cuenta 10 donde
// salieron 3. El spec pide un estado propio y la ecuación cerrada:
//
//   CLOSED_PARTIAL  ⟺  delivered > 0 ∧ cancelled > 0 ∧ delivered + cancelled = requested
// --------------------------------------------------------------------------
describe("resolveWaitlistDecision · ecuación terminal (T2.2b)", () => {
  const now = new Date("2026-08-18T12:00:00.000Z");

  it("cierra como CLOSED_PARTIAL, no como ENTREGADO", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 3 }));
    mockCasWrote(1);

    await resolveWaitlistDecision({ id: "pend-1", decision: "cerrar", actorId: "op-1" }, now);

    expect(tx.pending.updateMany).toHaveBeenCalledWith({
      where: { id: "pend-1", status: "PARCIAL" },
      data: expect.objectContaining({ status: "CLOSED_PARTIAL" }),
    });
  });

  it("registra en cancelledQuantity lo que NO se entregó", async () => {
    mockLockedPending(pendingForDelivery({ status: "PARCIAL", deliveredQuantity: 3 }));
    mockCasWrote(1);

    await resolveWaitlistDecision({ id: "pend-1", decision: "cerrar", actorId: "op-1" }, now);

    expect(tx.pending.updateMany).toHaveBeenCalledWith({
      where: { id: "pend-1", status: "PARCIAL" },
      // 10 pedidos, 3 entregados => 7 cancelados.
      data: expect.objectContaining({ cancelledQuantity: 7 }),
    });
  });

  // La invariante del spec, aseverada como ecuación y no como dos números
  // sueltos: es la propiedad que tiene que valer, no el caso particular.
  it("la ecuación cierra: entregado + cancelado = pedido", async () => {
    const pedido = 10;
    const entregado = 3;
    mockLockedPending(
      pendingForDelivery({ status: "PARCIAL", quantity: pedido, deliveredQuantity: entregado }),
    );
    mockCasWrote(1);

    await resolveWaitlistDecision({ id: "pend-1", decision: "cerrar", actorId: "op-1" }, now);

    const written = tx.pending.updateMany.mock.calls.at(-1)?.[0]?.data as {
      cancelledQuantity?: number;
    };
    expect(entregado + (written?.cancelledQuantity ?? 0)).toBe(pedido);
  });

  // Un cierre sin ninguna entrega es una cancelación, no un cierre parcial, y
  // ya lo rechaza `NOT_PARTIAL`. Este test fija que el estado nuevo NUNCA se
  // use con entregado en cero: `CLOSED_PARTIAL` exige `delivered > 0`.
  it("no llega a CLOSED_PARTIAL sin ninguna entrega", async () => {
    mockLockedPending(pendingForDelivery({ status: "PENDIENTE", deliveredQuantity: 0 }));

    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "cerrar", actorId: "op-1" }, now),
    ).resolves.toBe("NOT_PARTIAL");
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------
// Corregir un pendiente (gerencia, 2026-09-30).
//
// Quien tiene `canManageAllPendings` o `canEditAllPendings` corrige cualquier
// pendiente, las veces que haga falta. Sobre una fila AJENA, quien no opera la
// cola entera corrige solo los datos operativos: identidad del cliente y montos
// quedan protegidos. Toda corrección exige el testigo de concurrencia, y
// guardar sin cambios no escribe nada.
// --------------------------------------------------------------------------
describe("updatePending", () => {
  const now = new Date("2026-07-09T12:00:00.000Z");
  const LOADED_AT = new Date("2026-07-09T11:00:00.123Z");

  const fullFields = {
    state: "valid" as const,
    values: { customerName: "Ana corregida", customerPhone: "3001112233" },
  };

  // Una corrección COMPLETA (dueño o gerencia): todos los campos del formulario.
  const correction = {
    id: "pend-1",
    productId: "prod-1",
    quantity: 12,
    promisedAt: new Date("2026-08-01T15:00:00.000Z"),
    protectedFields: fullFields,
    manualSellerNameSent: false,
    expectedUpdatedAt: LOADED_AT,
  };

  // Una corrección RESTRINGIDA: el formulario ajeno no manda identidad ni montos.
  const restricted = {
    ...correction,
    protectedFields: { state: "absent" as const },
    zone: "Belén",
    note: "cambió la fecha",
  };

  // Los actores por su autoridad, no por su nombre de rol.
  // `canOrder` = `canOrderMissingItems` (autoridad de compras: ADMIN/SUPERADMIN).
  const OWNER = { actorId: "op-1", canManageAll: false, canEditAll: true, canOrder: false };
  const FOREIGN_EDITOR = { actorId: "bod-1", canManageAll: false, canEditAll: true, canOrder: false };
  const MANAGER = { actorId: "adm-1", canManageAll: true, canEditAll: true, canOrder: true };
  // Un rol sin ninguna de las dos autoridades: conserva el cupo de una sola
  // corrección sobre lo suyo. Ningún rol de la matriz actual cae acá, pero el
  // camino sigue existiendo.
  const QUOTA_OWNER = { actorId: "op-1", canManageAll: false, canEditAll: false, canOrder: false };

  // Dos consultas crudas comparten `$queryRaw`: el lock del pendiente y el de
  // sus faltantes originados. Se responden por SQL, no por orden de llamada.
  function lockedForEdit(
    overrides: Record<string, unknown> = {},
    originatedMissingItems: Array<{ status: string; confirmedAt?: Date | null }> = [],
  ) {
    const row = {
        id: "pend-1",
        productId: "prod-1",
        quantity: 10,
        status: "PENDIENTE",
        createdById: "op-1",
        deliveredQuantity: 0,
        invoicedQuantity: 0,
        sellerEditedAt: null,
        customerName: "Ana",
        customerPhone: "3009998877",
        customerAddress: null,
        note: null,
        manualSellerName: null,
        zone: null,
        totalAmount: null,
        paidAmount: 0,
        paymentMethod: null,
        promisedAt: new Date("2026-07-10T10:00:00.000Z"),
        updatedAt: LOADED_AT,
        inventoryReadyQuantity: 0,
        purchaseStatus: "POR_PEDIR",
        ...overrides,
    };
    tx.$queryRaw.mockImplementation((...args: unknown[]) =>
      Promise.resolve(
        lockSqlFrom(args).includes("missing_items") ? originatedMissingItems : [row],
      ),
    );
  }

  // The corrected fields are written in their own update. A quantity or
  // product change also writes the claim counters (release, then rebuild), so
  // the first update is not necessarily the correction itself.
  function detailWrites(): Array<Record<string, unknown>> {
    return tx.pending.update.mock.calls
      .map(([update]) => update.data as Record<string, unknown>)
      .filter((data) => "quantity" in data);
  }
  function writtenData(): Record<string, unknown> {
    const [data] = detailWrites();
    if (!data) throw new Error("no correction was written");
    return data;
  }

  it("el lock lee updatedAt para comparar el testigo bajo el FOR UPDATE", async () => {
    lockedForEdit();

    await updatePending({ ...correction, ...OWNER }, now);

    const sql = tx.$queryRaw.mock.calls
      .map((call) => lockSqlFrom(call))
      .find((text) => /FROM pendings[\s\S]*FOR UPDATE/.test(text))!;
    expect(sql).toContain('"updatedAt"');
    expect(sql).toContain("FOR UPDATE");
  });

  // Orden de candados products → pendings (T10). Cambiar el producto escribe la
  // FK `productId` y eso toma KEY SHARE sobre el producto NUEVO. Tomado después
  // del pendiente, dos correcciones cruzadas (X↔Y) y dos recepciones formaban un
  // ciclo de cuatro. Se toma ANTES del FOR UPDATE del pendiente.
  describe("orden de candados al cambiar el producto", () => {
    function sqls(): string[] {
      return tx.$queryRaw.mock.calls.map((call) => lockSqlFrom(call));
    }

    it("lee el producto sin candado, toma KEY SHARE sobre el nuevo y RECIÉN después bloquea el pendiente", async () => {
      lockedForEdit();

      await updatePending({ ...correction, productId: "prod-2", ...MANAGER }, now);

      const all = sqls();
      const preReadAt = all.findIndex(
        (sql) => sql.includes('SELECT "productId" FROM pendings') && !sql.includes("FOR UPDATE"),
      );
      const productAt = all.findIndex((sql) => /FROM products[\s\S]*FOR KEY SHARE/.test(sql));
      const pendingAt = all.findIndex((sql) => /FROM pendings[\s\S]*FOR UPDATE/.test(sql));
      expect(preReadAt).toBe(0);
      expect(productAt).toBeGreaterThan(preReadAt);
      expect(pendingAt).toBeGreaterThan(productAt);
      expect(tx.$queryRaw.mock.calls[productAt]!.slice(1)).toContain("prod-2");
    });

    it("con el mismo producto toma producto y lotes ANTES que el pendiente", async () => {
      lockedForEdit();

      await updatePending({ ...correction, ...MANAGER }, now);

      // A quantity correction rebuilds the claim, so it needs the same order
      // as delivery and reception: products → batches → pendings.
      const all = sqls();
      const productAt = all.findIndex((sql) => /FROM products[\s\S]*FOR KEY SHARE/.test(sql));
      const batchAt = all.findIndex((sql) => /FROM product_batches[\s\S]*FOR UPDATE/.test(sql));
      const pendingAt = all.findIndex((sql) => /FROM pendings[\s\S]*FOR UPDATE/.test(sql));
      expect(productAt).toBeGreaterThanOrEqual(0);
      expect(batchAt).toBeGreaterThan(productAt);
      expect(pendingAt).toBeGreaterThan(batchAt);
    });
  });

  describe("alcance", () => {
    it("el dueño corrige el suyo", async () => {
      lockedForEdit();

      const result = await updatePending({ ...correction, ...OWNER }, now);

      expect(result.rejection).toBeNull();
      expect(writtenData()).toEqual(expect.objectContaining({ quantity: 12 }));
    });

    it("quien tiene canEditAllPendings corrige una fila ajena", async () => {
      lockedForEdit();

      const result = await updatePending({ ...restricted, ...FOREIGN_EDITOR }, now);

      expect(result.rejection).toBeNull();
      expect(detailWrites()).toHaveLength(1);
    });

    it("gerencia corrige una fila ajena con todos los campos", async () => {
      lockedForEdit();

      const result = await updatePending({ ...correction, ...MANAGER }, now);

      expect(result.rejection).toBeNull();
      expect(writtenData()).toEqual(
        expect.objectContaining({ customerName: "Ana corregida", quantity: 12 }),
      );
    });

    it("sin ninguna de las dos autoridades, la fila ajena se rechaza NOT_OWNER", async () => {
      lockedForEdit({ createdById: "otro" });

      const result = await updatePending({ ...correction, ...QUOTA_OWNER }, now);

      expect(result.rejection).toBe("NOT_OWNER");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("una fila sin dueño es ajena para todos", async () => {
      lockedForEdit({ createdById: null });

      const result = await updatePending({ ...correction, ...QUOTA_OWNER }, now);

      expect(result.rejection).toBe("NOT_OWNER");
    });
  });

  describe("cupo de corrección", () => {
    it("quien tiene canEditAllPendings corrige varias veces y no consume cupo", async () => {
      lockedForEdit({ sellerEditedAt: new Date("2026-07-08T10:00:00.000Z") });

      const result = await updatePending({ ...correction, ...OWNER }, now);

      expect(result.rejection).toBeNull();
      expect(writtenData()).not.toHaveProperty("sellerEditedAt");
    });

    it("sin ninguna de las dos autoridades rige la corrección única", async () => {
      lockedForEdit();
      const first = await updatePending({ ...correction, ...QUOTA_OWNER }, now);
      expect(first.rejection).toBeNull();
      expect(writtenData()).toEqual(expect.objectContaining({ sellerEditedAt: now }));

      tx.pending.update.mockClear();
      lockedForEdit({ sellerEditedAt: now });
      const second = await updatePending({ ...correction, ...QUOTA_OWNER }, now);
      expect(second.rejection).toBe("ALREADY_EDITED");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("gerencia no consume el cupo del vendedor", async () => {
      lockedForEdit({ sellerEditedAt: new Date("2026-07-08T10:00:00.000Z") });

      await updatePending({ ...correction, ...MANAGER }, now);

      expect(writtenData()).not.toHaveProperty("sellerEditedAt");
    });
  });

  describe("reglas de estado (sin cambios)", () => {
    it.each([
      ["dueño", OWNER],
      ["ajeno", FOREIGN_EDITOR],
      ["gerencia", MANAGER],
    ] as const)("no corrige un pendiente ya cerrado (%s)", async (_label, actor) => {
      lockedForEdit({ status: "ENTREGADO" });

      const result = await updatePending({ ...restricted, ...actor }, now);

      expect(result.rejection).toBe("ALREADY_CLOSED");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("no deja bajar la cantidad por debajo de lo ya facturado o entregado", async () => {
      lockedForEdit({ invoicedQuantity: 8, deliveredQuantity: 5, createdById: "otro" });

      const result = await updatePending({ ...restricted, quantity: 4, ...FOREIGN_EDITOR }, now);

      expect(result.rejection).toBe("BELOW_COMMITTED");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });
  });

  describe("corrección restringida (fila ajena sin canManageAllPendings)", () => {
    it("escribe SOLO los campos operativos y deja intactos identidad y montos", async () => {
      lockedForEdit({ createdById: "otro", totalAmount: 50_000, paidAmount: 20_000 });

      const result = await updatePending({ ...restricted, ...FOREIGN_EDITOR }, now);

      expect(result.rejection).toBeNull();
      expect(result.restricted).toBe(true);
      const data = writtenData();
      expect(data).toEqual({
        productId: "prod-1",
        quantity: 12,
        promisedAt: new Date("2026-08-01T15:00:00.000Z"),
        zone: "Belén",
        note: "cambió la fecha",
      });
      for (const field of [
        "customerName",
        "customerPhone",
        "customerAddress",
        "totalAmount",
        "paidAmount",
        "paymentMethod",
        "manualSellerName",
        "createdById",
        "sellerEditedAt",
      ]) {
        expect(data).not.toHaveProperty(field);
      }
    });

    it.each(["valid", "invalid"] as const)(
      "un campo protegido PRESENTE (%s) es una solicitud inválida y no escribe",
      async (state) => {
        lockedForEdit({ createdById: "otro" });
        const protectedFields =
          state === "valid" ? fullFields : ({ state: "invalid" } as const);

        const result = await updatePending(
          { ...restricted, protectedFields, ...FOREIGN_EDITOR },
          now,
        );

        expect(result.rejection).toBe("INVALID_REQUEST");
        // Motivo neutral para la auditoría: no afirma intención, describe el hecho.
        expect(result.detail).toBe("campo no permitido en esta corrección");
        expect(tx.pending.update).not.toHaveBeenCalled();
      },
    );

    // El vendedor escrito tampoco entra en la corrección ajena: su formulario no
    // lo renderiza, así que su sola presencia —aunque vacía— es inválida.
    it("el vendedor escrito PRESENTE es una solicitud inválida y no escribe", async () => {
      lockedForEdit({ createdById: "otro" });

      const result = await updatePending(
        { ...restricted, manualSellerNameSent: true, ...FOREIGN_EDITOR },
        now,
      );

      expect(result.rejection).toBe("INVALID_REQUEST");
      expect(result.detail).toBe("campo no permitido en esta corrección");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it.each([
      ["facturado", { invoicedQuantity: 2 }],
      ["entregado", { deliveredQuantity: 1, invoicedQuantity: 1 }],
    ] as const)("no cambia el producto de un pendiente ya %s", async (_label, qty) => {
      lockedForEdit({ createdById: "otro", ...qty });

      const result = await updatePending(
        { ...restricted, productId: "prod-2", ...FOREIGN_EDITOR },
        now,
      );

      expect(result.rejection).toBe("PRODUCT_LOCKED");
      expect(tx.pending.update).not.toHaveBeenCalled();
      expect(tx.missingItem.updateMany).not.toHaveBeenCalled();
    });

    it("sin facturar ni entregar, el producto se cambia con sus efectos de siempre", async () => {
      lockedForEdit({ createdById: "otro" });

      const result = await updatePending(
        { ...restricted, productId: "prod-2", ...FOREIGN_EDITOR },
        now,
      );

      expect(result.rejection).toBeNull();
      expect(tx.missingItem.updateMany).toHaveBeenCalledWith({
        where: { originId: "pend-1", status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
        data: { status: "CANCELADO" },
      });
    });

    it("con el producto sin cambiar, lo facturado no bloquea el resto de la corrección", async () => {
      lockedForEdit({ createdById: "otro", invoicedQuantity: 2 });

      const result = await updatePending({ ...restricted, ...FOREIGN_EDITOR }, now);

      expect(result.rejection).toBeNull();
    });
  });

  // ------------------------------------------------------------------------
  // Abastecimiento en curso (T5): sobre una fila AJENA, el producto tampoco se
  // cambia si ya hay stock asignado o reservado para el pendiente, o si su
  // faltante ya se pidió o llegó a bodega. Cambiarlo cancelaría ese faltante y
  // soltaría la reserva: deshacer una compra desde una corrección.
  // ------------------------------------------------------------------------
  describe("producto bloqueado por abastecimiento en curso (restringida)", () => {
    const SUPPLY_BLOCKS = [
      ["stock asignado (inventoryReadyQuantity)", { inventoryReadyQuantity: 3 }, [], []],
      ["reserva viva de lotes", {}, [{ id: "res-1", pendingId: "pend-1", batchId: "b-1", quantity: 2 }], []],
      ["faltante PEDIDO", {}, [], [{ status: "PEDIDO" }]],
      ["faltante EN_BODEGA", {}, [], [{ status: "EN_BODEGA" }]],
      ["gestión SOLICITADO (ya se pidió al proveedor)", { purchaseStatus: "SOLICITADO" }, [], []],
      // "OK gerencia": FALTANTE con `confirmedAt` es un faltante YA pedido (la
      // vista "ordered" de faltantes lo cuenta así).
      [
        "faltante FALTANTE con OK gerencia (confirmedAt)",
        {},
        [],
        [{ status: "FALTANTE", confirmedAt: new Date("2026-07-08T10:00:00.000Z") }],
      ],
    ] as const;

    function arrange(
      overrides: Record<string, unknown>,
      reservations: readonly unknown[],
      missing: ReadonlyArray<{ status: string; confirmedAt?: Date | null }>,
    ) {
      lockedForEdit({ createdById: "otro", ...overrides }, [...missing]);
      tx.pendingInventoryReservation.findMany.mockResolvedValue([...reservations]);
    }

    it.each(SUPPLY_BLOCKS)(
      "%s: rechaza cambiar el producto sin escribir ni tocar faltantes o reservas",
      async (_label, overrides, reservations, missing) => {
        arrange(overrides, reservations, missing);

        const result = await updatePending(
          { ...restricted, productId: "prod-2", ...FOREIGN_EDITOR },
          now,
        );

        expect(result.rejection).toBe("PRODUCT_LOCKED_SUPPLY");
        expect(tx.pending.update).not.toHaveBeenCalled();
        expect(tx.missingItem.updateMany).not.toHaveBeenCalled();
        expect(tx.pendingInventoryReservation.deleteMany).not.toHaveBeenCalled();
      },
    );

    it("los faltantes originados se leen bajo lock, después del pendiente", async () => {
      arrange({}, [], [{ status: "PEDIDO" }]);

      await updatePending({ ...restricted, productId: "prod-2", ...FOREIGN_EDITOR }, now);

      const sqls = tx.$queryRaw.mock.calls.map((call) => lockSqlFrom(call));
      const pendingAt = sqls.findIndex((sql) => /FROM pendings[\s\S]*FOR UPDATE/.test(sql));
      const missingAt = sqls.findIndex((sql) => sql.includes("missing_items"));
      expect(pendingAt).toBeGreaterThanOrEqual(0);
      expect(missingAt).toBeGreaterThan(pendingAt);
      expect(sqls[missingAt]).toContain("FOR UPDATE");
    });

    it.each(SUPPLY_BLOCKS)(
      "%s: con el MISMO producto, el resto de la corrección se guarda",
      async (_label, overrides, reservations, missing) => {
        arrange(overrides, reservations, missing);

        const result = await updatePending({ ...restricted, ...FOREIGN_EDITOR }, now);

        expect(result.rejection).toBeNull();
        expect(writtenData()).toEqual(expect.objectContaining({ quantity: 12, zone: "Belén" }));
        expect(tx.missingItem.updateMany).not.toHaveBeenCalled();
      },
    );

    it.each(["POR_PEDIR", "BUSQUEDA", "COTIZANDO", "AGOTADO"])(
      "gestión %s no bloquea: todavía no hay compra hecha",
      async (purchaseStatus) => {
        arrange({ purchaseStatus }, [], []);

        const result = await updatePending(
          { ...restricted, productId: "prod-2", ...FOREIGN_EDITOR },
          now,
        );

        expect(result.rejection).toBeNull();
      },
    );

    it("un faltante FALTANTE, RECIBIDO o CANCELADO no bloquea: el cambio corre con sus efectos", async () => {
      arrange({}, [], [
        { status: "FALTANTE", confirmedAt: null },
        { status: "RECIBIDO", confirmedAt: null },
        { status: "CANCELADO", confirmedAt: null },
      ]);

      const result = await updatePending(
        { ...restricted, productId: "prod-2", ...FOREIGN_EDITOR },
        now,
      );

      expect(result.rejection).toBeNull();
      expect(tx.missingItem.updateMany).toHaveBeenCalledWith({
        where: { originId: "pend-1", status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
        data: { status: "CANCELADO" },
      });
    });

    // Gerencia sobre una fila ajena y ADMIN sobre la suya siguen pudiendo
    // cambiar el producto en estos estados. (El dueño sin autoridad de compras
    // queda contenido aparte, ver "mercadería apartada en una corrección propia".)
    it.each([
      ["gerencia sobre ajena", MANAGER, "otro"],
      ["ADMIN sobre la suya", MANAGER, "adm-1"],
    ] as const)("%s: sigue pudiendo cambiar el producto con abastecimiento en curso", async (_l, actor, createdById) => {
      lockedForEdit(
        { createdById, inventoryReadyQuantity: 3 },
        [{ status: "PEDIDO" }],
      );
      tx.pendingInventoryReservation.findMany.mockResolvedValue([
        { id: "res-1", pendingId: "pend-1", batchId: "b-1", quantity: 2 },
      ]);

      const result = await updatePending({ ...correction, productId: "prod-2", ...actor }, now);

      expect(result.rejection).toBeNull();
      expect(tx.missingItem.updateMany).toHaveBeenCalled();
      expect(tx.pendingInventoryReservation.deleteMany).toHaveBeenCalled();
    });
  });

  // ------------------------------------------------------------------------
  // Contención T9: soltar una reserva de recepción hoy pierde unidades
  // (defecto conocido, sin corregir). Hasta que se corrija, el dueño de un
  // pendiente con mercadería apartada no le cambia el producto salvo que tenga
  // autoridad de compras (`canOrderMissingItems`).
  // ------------------------------------------------------------------------
  describe("mercadería apartada en una corrección propia", () => {
    const STOCK_SET_ASIDE = [
      ["stock asignado", { inventoryReadyQuantity: 3 }, []],
      ["reserva viva de lotes", {}, [{ id: "res-1", pendingId: "pend-1", batchId: "b-1", quantity: 2 }]],
    ] as const;

    // OPERADOR y BODEGA (`canEditAllPendings`) y SUPERVISOR (`canManageAllPendings`):
    // ninguno tiene autoridad de compras.
    const OWNERS_WITHOUT_PURCHASING = [
      ["OPERADOR", { actorId: "op-1", canManageAll: false, canEditAll: true, canOrder: false }],
      ["BODEGA", { actorId: "op-1", canManageAll: false, canEditAll: true, canOrder: false }],
      ["SUPERVISOR", { actorId: "op-1", canManageAll: true, canEditAll: true, canOrder: false }],
    ] as const;

    for (const [role, actor] of OWNERS_WITHOUT_PURCHASING) {
      it.each(STOCK_SET_ASIDE)(`${role} dueño, %s: rechaza cambiar el producto sin escribir nada`, async (_l, overrides, reservations) => {
        lockedForEdit({ createdById: "op-1", ...overrides });
        tx.pendingInventoryReservation.findMany.mockResolvedValue([...reservations]);

        const result = await updatePending({ ...correction, productId: "prod-2", ...actor }, now);

        expect(result.rejection).toBe("PRODUCT_LOCKED_STOCK");
        expect(tx.pending.update).not.toHaveBeenCalled();
        expect(tx.missingItem.updateMany).not.toHaveBeenCalled();
        expect(tx.pendingInventoryReservation.deleteMany).not.toHaveBeenCalled();
      });

      it(`${role} dueño: con el mismo producto corrige el resto`, async () => {
        lockedForEdit({ createdById: "op-1", inventoryReadyQuantity: 3 });

        const result = await updatePending({ ...correction, ...actor }, now);

        expect(result.rejection).toBeNull();
        expect(writtenData()).toEqual(expect.objectContaining({ quantity: 12 }));
      });
    }

    it("ADMIN dueño (autoridad de compras) sigue cambiando el producto", async () => {
      lockedForEdit({ createdById: "adm-1", inventoryReadyQuantity: 3 });

      const result = await updatePending({ ...correction, productId: "prod-2", ...MANAGER }, now);

      expect(result.rejection).toBeNull();
      expect(writtenData()).toEqual(expect.objectContaining({ productId: "prod-2" }));
    });

    it("OPERADOR dueño sin mercadería apartada cambia el producto como siempre", async () => {
      lockedForEdit({ createdById: "op-1" });

      const result = await updatePending({ ...correction, productId: "prod-2", ...OWNER }, now);

      expect(result.rejection).toBeNull();
      expect(tx.missingItem.updateMany).toHaveBeenCalled();
    });
  });

  describe("corrección completa (propia o de gerencia)", () => {
    it("exige la identidad: sin campos protegidos es una solicitud inválida", async () => {
      lockedForEdit();

      const result = await updatePending(
        { ...correction, protectedFields: { state: "absent" }, ...OWNER },
        now,
      );

      expect(result.rejection).toBe("INVALID_REQUEST");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("datos protegidos mal escritos son un error de validación, no una solicitud inválida", async () => {
      lockedForEdit();

      const result = await updatePending(
        { ...correction, protectedFields: { state: "invalid" }, ...MANAGER },
        now,
      );

      expect(result.rejection).toBe("INVALID_DATA");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    // La corrección no es la captura: nunca escribe el PRODUCTO, que es donde
    // vive la presentación guardada.
    it("corregir no toca la presentación guardada en el producto", async () => {
      lockedForEdit();

      await updatePending({ ...correction, ...MANAGER }, now);

      expect(tx.product.create).not.toHaveBeenCalled();
      expect(writtenData()).not.toHaveProperty("unit");
      expect(writtenData()).not.toHaveProperty("product");
    });

    it("corrige el vendedor escrito, y vacío lo guarda en null", async () => {
      lockedForEdit();
      await updatePending(
        { ...correction, manualSellerName: "Carlos Gómez", manualSellerNameSent: true, ...OWNER },
        now,
      );
      expect(writtenData()).toEqual(expect.objectContaining({ manualSellerName: "Carlos Gómez" }));

      tx.pending.update.mockClear();
      lockedForEdit({ manualSellerName: "Carlos Gómez", createdById: "otro" });
      await updatePending({ ...correction, manualSellerNameSent: true, ...MANAGER }, now);
      expect(writtenData()).toEqual(expect.objectContaining({ manualSellerName: null }));
    });

    it("al cambiar de producto cancela el faltante que ya no sirve", async () => {
      lockedForEdit();

      await updatePending({ ...correction, productId: "prod-2", ...MANAGER }, now);

      expect(tx.missingItem.updateMany).toHaveBeenCalledWith({
        where: { originId: "pend-1", status: { in: ["FALTANTE", "PEDIDO", "EN_BODEGA"] } },
        data: { status: "CANCELADO" },
      });
    });
  });

  describe("concurrencia optimista", () => {
    it.each([
      ["dueño", OWNER, correction],
      ["ajeno", FOREIGN_EDITOR, restricted],
      ["gerencia", MANAGER, correction],
    ] as const)("rechaza un formulario viejo (%s)", async (_label, actor, input) => {
      lockedForEdit({ updatedAt: new Date("2026-07-09T11:30:00.000Z") });

      const result = await updatePending({ ...input, ...actor }, now);

      expect(result.rejection).toBe("STALE");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("compara al milisegundo", async () => {
      lockedForEdit({ updatedAt: new Date(LOADED_AT.getTime() + 1) });

      const result = await updatePending({ ...correction, ...MANAGER }, now);

      expect(result.rejection).toBe("STALE");
    });

    it("sin testigo es una solicitud inválida", async () => {
      lockedForEdit();

      const result = await updatePending(
        { ...correction, expectedUpdatedAt: null, ...MANAGER },
        now,
      );

      expect(result.rejection).toBe("INVALID_REQUEST");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });
  });

  describe("guardar sin cambios", () => {
    it("una corrección completa idéntica no escribe nada", async () => {
      lockedForEdit({
        productId: "prod-1",
        quantity: 12,
        promisedAt: new Date("2026-08-01T15:00:00.000Z"),
        customerName: "Ana corregida",
        customerPhone: "3001112233",
      });

      const result = await updatePending({ ...correction, ...OWNER }, now);

      expect(result).toEqual(
        expect.objectContaining({ rejection: null, outcome: "UNCHANGED" }),
      );
      expect(tx.pending.update).not.toHaveBeenCalled();
      expect(tx.missingItem.updateMany).not.toHaveBeenCalled();
    });

    it("una corrección restringida idéntica en sus campos editables no escribe nada", async () => {
      lockedForEdit({
        createdById: "otro",
        quantity: 12,
        promisedAt: new Date("2026-08-01T15:00:00.000Z"),
        zone: "Belén",
        note: "cambió la fecha",
      });

      const result = await updatePending({ ...restricted, ...FOREIGN_EDITOR }, now);

      expect(result.outcome).toBe("UNCHANGED");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("sin cambios no consume el cupo de la corrección única", async () => {
      lockedForEdit({
        quantity: 12,
        promisedAt: new Date("2026-08-01T15:00:00.000Z"),
        customerName: "Ana corregida",
        customerPhone: "3001112233",
      });

      const result = await updatePending({ ...correction, ...QUOTA_OWNER }, now);

      expect(result.outcome).toBe("UNCHANGED");
      expect(tx.pending.update).not.toHaveBeenCalled();
    });

    it("un rechazo nunca se confunde con 'sin cambios'", async () => {
      lockedForEdit({
        createdById: "otro",
        quantity: 12,
        promisedAt: new Date("2026-08-01T15:00:00.000Z"),
        updatedAt: new Date("2026-07-09T11:30:00.000Z"),
      });

      const result = await updatePending({ ...restricted, ...FOREIGN_EDITOR }, now);

      expect(result.rejection).toBe("STALE");
      expect(result.outcome).toBeUndefined();
    });

    it("una corrección con cambios devuelve UPDATED", async () => {
      lockedForEdit();

      const result = await updatePending({ ...correction, ...OWNER }, now);

      expect(result.outcome).toBe("UPDATED");
    });
  });

  // ------------------------------------------------------------------------
  // A product or quantity correction rebuilds the claim against the shelf
  // (`reclaimPendingStock`). When that rebuild leaves the pending AVAILABLE it
  // is the same availability transition an inventory entry or a ready-at-
  // capture registration produces, so it must enqueue the same canonical
  // notice, in the same transaction, deduplicated by the transition key.
  // ------------------------------------------------------------------------
  describe("availability notice when the claim is rebuilt", () => {
    // The outbox as the unique index sees it: one row per recipient,
    // aggregate and transition key. A repeated transition finds its row.
    let outbox: Map<string, Record<string, unknown>>;

    function outboxKey(identity: Record<string, unknown>): string {
      return [
        identity.recipientId,
        identity.aggregateType,
        identity.aggregateId,
        identity.transitionKey,
      ].join("|");
    }

    beforeEach(() => {
      outbox = new Map();
      tx.notificationOutbox.findUnique.mockImplementation(({ where }) =>
        Promise.resolve(
          outbox.get(outboxKey(where.recipientId_aggregateType_aggregateId_transitionKey)) ?? null,
        ),
      );
      tx.notificationOutbox.create.mockImplementation(({ data }) => {
        const row = { id: `outbox-${outbox.size + 1}`, ...data };
        outbox.set(outboxKey(data), row);
        return Promise.resolve(row);
      });
      tx.pendingInventoryReservation.groupBy.mockResolvedValue([]);
      tx.missingItem.findFirst.mockResolvedValue(null);
      tx.missingItem.create.mockImplementation(({ data }) =>
        Promise.resolve({ id: "miss-1", ...data }),
      );
      tx.user.findMany.mockResolvedValue([]);
    });

    afterEach(() => {
      tx.pending.findUnique.mockReset();
      tx.notificationOutbox.findUnique.mockReset();
      tx.notificationOutbox.create.mockReset();
      tx.missingItem.findFirst.mockReset();
      tx.missingItem.create.mockReset();
      tx.user.findMany.mockReset();
    });

    /**
     * The locked pending, plus `units` free on one batch of its product. The
     * claimable-batch lock is the only `FOR UPDATE OF pb` that filters by
     * batch status; the rest of the SQL keeps answering as `lockedForEdit`.
     */
    function lockedWithShelf(units: number, overrides: Record<string, unknown> = {}) {
      lockedForEdit(overrides);
      const base = tx.$queryRaw.getMockImplementation()!;
      tx.$queryRaw.mockImplementation((...args: unknown[]) => {
        const sql = lockSqlFrom(args);
        if (sql.includes("FOR UPDATE OF pb") && sql.includes("pb.status")) {
          return Promise.resolve(units > 0 ? [{ id: "batch-1", quantity: units }] : []);
        }
        return base(...args);
      });
      // The outbox reads the recipient from the aggregate, never from the caller.
      const createdById = "createdById" in overrides ? overrides.createdById : "op-1";
      tx.pending.findUnique.mockResolvedValue({ id: "pend-1", createdById });
    }

    function enqueued(): Array<Record<string, unknown>> {
      return tx.notificationOutbox.create.mock.calls.map(
        ([args]) => (args as { data: Record<string, unknown> }).data,
      );
    }

    it("a quantity correction that the shelf covers enqueues the full notice for the creator", async () => {
      lockedWithShelf(20);

      await updatePending({ ...correction, ...OWNER }, now);

      expect(enqueued()).toEqual([
        expect.objectContaining({
          recipientId: "op-1",
          eventType: "pending.availability.full",
          aggregateType: "Pending",
          aggregateId: "pend-1",
          transitionKey: "DISPONIBLE_COMPLETO",
        }),
      ]);
      // Inside the correction's transaction, never through the global client.
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    it("a product change that lands on stock enqueues the notice", async () => {
      lockedWithShelf(20);

      await updatePending({ ...correction, productId: "prod-2", ...MANAGER }, now);

      expect(enqueued()).toEqual([
        expect.objectContaining({ recipientId: "op-1", transitionKey: "DISPONIBLE_COMPLETO" }),
      ]);
    });

    it("a correction the shelf covers only in part enqueues the partial notice", async () => {
      lockedWithShelf(5);

      await updatePending({ ...correction, ...OWNER }, now);

      expect(enqueued()).toEqual([
        expect.objectContaining({
          eventType: "pending.availability.partial",
          transitionKey: "DISPONIBLE_PARCIAL",
        }),
      ]);
    });

    it("repeating the same transition never creates a second notice", async () => {
      lockedWithShelf(20);
      await updatePending({ ...correction, ...OWNER }, now);

      // A second correction of the same pending that also ends complete.
      lockedWithShelf(20, { quantity: 12 });
      await updatePending({ ...correction, quantity: 11, ...OWNER }, now);

      expect(tx.notificationOutbox.create).toHaveBeenCalledTimes(1);
      expect(outbox.size).toBe(1);
    });

    it("a rebuild that leaves the pending without stock enqueues nothing", async () => {
      lockedWithShelf(0);

      await updatePending({ ...correction, ...OWNER }, now);

      expect(tx.notificationOutbox.findUnique).not.toHaveBeenCalled();
      expect(tx.notificationOutbox.create).not.toHaveBeenCalled();
    });

    it("a correction that does not touch the claim enqueues nothing", async () => {
      lockedWithShelf(20, { quantity: 12 });

      await updatePending({ ...correction, quantity: 12, ...OWNER }, now);

      expect(tx.notificationOutbox.create).not.toHaveBeenCalled();
    });

    it("an ownerless pending made available by the rebuild reaches supervision", async () => {
      lockedWithShelf(20, { createdById: null });
      tx.user.findMany.mockResolvedValue([{ id: "adm-1" }, { id: "sup-1" }]);

      await updatePending({ ...correction, ...MANAGER }, now);

      expect(enqueued().map((data) => data.recipientId)).toEqual(["adm-1", "sup-1"]);
      expect(enqueued().every((data) => data.transitionKey === "DISPONIBLE_COMPLETO")).toBe(true);
    });
  });
});

// --------------------------------------------------------------------------
// Leer y corregir todo NO abre operar lo ajeno (gerencia, 2026-09-30).
//
// Con el alcance que las Server Actions derivan de la matriz real, vendedor y
// bodega siguen sin poder entregar, cancelar, contactar, facturar ni responder
// la lista de espera sobre un pendiente ajeno.
// --------------------------------------------------------------------------
describe("acciones de cliente sobre filas ajenas · OPERADOR y BODEGA", () => {
  const now = new Date("2026-07-09T12:00:00.000Z");
  const foreign = () =>
    mockLockedPending(pendingForDelivery({ createdById: "otro-vendedor", status: "PARCIAL", deliveredQuantity: 2 }));

  it.each(["OPERADOR", "BODEGA"] as const)("%s: todas rechazan NOT_OWNER", async (role) => {
    const canManageAll = can(role, "canManageAllPendings");
    expect(canManageAll).toBe(false);

    foreign();
    const delivered = await deliverPending(
      { id: "pend-1", quantity: 1, deliveredById: "me", canManageAll },
      now,
    );
    expect(delivered.rejection).toBe("NOT_OWNER");

    foreign();
    const cancelled = await cancelPendingCommitment(
      { id: "pend-1", cancelledById: "me", canManageAll },
      now,
    );
    expect(cancelled.rejection).toBe("NOT_OWNER");

    foreign();
    await expect(contactPending({ id: "pend-1", actorId: "me", canManageAll }, now)).resolves.toBe(
      "NOT_OWNER",
    );

    foreign();
    await expect(
      invoicePending(
        { id: "pend-1", actorId: "me", scope: invoiceScopeFor(role), quantity: 1, expectedInvoicedQuantity: 10 },
        now,
      ),
    ).resolves.toBe("NOT_OWNER");

    foreign();
    await expect(
      resolveWaitlistDecision({ id: "pend-1", decision: "espera", actorId: "me", canManageAll }, now),
    ).resolves.toBe("NOT_OWNER");

    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(tx.pending.updateMany).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------
// El formulario de corrección: mismo alcance que la acción, identidad por fila.
// --------------------------------------------------------------------------
describe("getPendingForEdit", () => {
  const row = {
    id: "pend-1",
    productId: "prod-1",
    quantity: 10,
    status: "PENDIENTE",
    createdById: "op-1",
    deliveredQuantity: 0,
    invoicedQuantity: 0,
    sellerEditedAt: null,
    customerName: "Ana",
    customerPhone: "3009998877",
    customerAddress: "Calle 1",
    note: "nota",
    manualSellerName: null,
    zone: null,
    totalAmount: 50_000,
    paidAmount: 0,
    paymentMethod: null,
    promisedAt: new Date("2026-07-10T10:00:00.000Z"),
    updatedAt: new Date("2026-07-09T11:00:00.123Z"),
  };

  beforeEach(() => {
    prismaMock.pending.findUnique.mockResolvedValue(row);
    prismaMock.pendingInventoryReservation.findMany.mockResolvedValue([]);
  });

  // La pantalla necesita saber si hay mercadería apartada para mostrar el
  // producto bloqueado al dueño sin autoridad de compras (contención T9).
  it.each([
    ["sin stock ni reservas", {}, [], false],
    ["con stock asignado", { inventoryReadyQuantity: 2 }, [], true],
    ["con reserva viva", {}, [{ id: "r", pendingId: "pend-1", batchId: "b", quantity: 1 }], true],
  ] as const)("informa si hay mercadería apartada: %s", async (_l, overrides, reservations, expected) => {
    prismaMock.pending.findUnique.mockResolvedValue({ ...row, inventoryReadyQuantity: 0, ...overrides });
    prismaMock.pendingInventoryReservation.findMany.mockResolvedValue([...reservations]);

    const view = await getPendingForEdit({ id: "pend-1", actor: { role: "OPERADOR", userId: "op-1" } });

    expect(view!.stockSetAside).toBe(expected);
  });

  it.each(["OPERADOR", "BODEGA"] as const)(
    "%s abre una fila ajena restringida y sin la identidad del cliente",
    async (role) => {
      const view = await getPendingForEdit({ id: "pend-1", actor: { role, userId: "otro" } });

      expect(view).not.toBeNull();
      expect(view!.restricted).toBe(true);
      // Lo que el formulario restringido no muestra tampoco viaja en sus props.
      for (const field of [
        "customerName",
        "customerPhone",
        "customerAddress",
        "totalAmount",
        "paidAmount",
        "paymentMethod",
        "manualSellerName",
      ]) {
        expect(view!.pending).not.toHaveProperty(field);
      }
      expect(view!.pending.note).toBe("nota");
      expect(view!.pending.updatedAt).toEqual(row.updatedAt);
    },
  );

  it.each(["OPERADOR", "BODEGA"] as const)(
    "%s abre su propia fila completa y con la identidad",
    async (role) => {
      const view = await getPendingForEdit({ id: "pend-1", actor: { role, userId: "op-1" } });

      expect(view!.restricted).toBe(false);
      expect(view!.pending).toHaveProperty("customerName", "Ana");
      expect(view!.pending).toEqual(expect.objectContaining({ totalAmount: 50_000, paidAmount: 0 }));
    },
  );

  it.each(["SUPERVISOR", "ADMIN", "SUPERADMIN"] as const)(
    "%s abre cualquier fila completa",
    async (role) => {
      const view = await getPendingForEdit({ id: "pend-1", actor: { role, userId: "otro" } });

      expect(view!.restricted).toBe(false);
      expect(view!.pending).toHaveProperty("customerName", "Ana");
    },
  );

  it("un pendiente que no existe devuelve null", async () => {
    prismaMock.pending.findUnique.mockResolvedValue(null);

    await expect(
      getPendingForEdit({ id: "x", actor: { role: "ADMIN", userId: "a" } }),
    ).resolves.toBeNull();
  });
});

// --------------------------------------------------------------------------
// S2b · 2-A — la cola de identidad pendiente: quién ve qué.
//
// La política de rol vive en `permissions.ts` y se RESUELVE acá; el
// repositorio recibe un alcance ya decidido y no vuelve a opinar. Un segundo
// lugar que decida quién ve qué es exactamente cómo una de las dos copias
// termina filtrando, y filtrando en silencio.
// --------------------------------------------------------------------------
describe("getPendingIdentityQueue · alcance por rol", () => {
  const EMPTY = { items: [], nextCursor: null };

  beforeEach(() => {
    repo.listPendingIdentityQueue.mockResolvedValue(EMPTY);
  });

  // Gerencia: ve la cola entera, así que el filtro por dueño NO viaja.
  it.each(["SUPERADMIN", "ADMIN", "SUPERVISOR"] as const)(
    "%s consulta la cola global, sin filtro de dueño",
    async (role) => {
      await getPendingIdentityQueue({ role, userId: "u-1" });

      expect(repo.listPendingIdentityQueue).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: undefined }),
      );
    },
  );

  // Quien no ve toda la cola recibe SOLO lo suyo. El filtro viaja al
  // repositorio, que es donde entra en el WHERE: si se aplicara después de
  // contar, el conteo seguiría siendo el global y la fuga sería el número.
  //
  // Bodega pasó a leer la cola completa (`canReadAllPendings`), y eso alcanza
  // también a ESTA cola: la de identidad es una cola de pendientes. Es
  // consecuencia buscada del cambio de alcance, no un descuido.
  it("BODEGA consulta la cola completa, no solo lo suyo", async () => {
    await getPendingIdentityQueue({ role: "BODEGA", userId: "u-7" });

    expect(repo.listPendingIdentityQueue).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: undefined }),
    );
  });

  // OPERADOR captura pendientes, pero no tiene `canFixProductIdentity`: no
  // puede resolver una sola fila de esta cola. Se lo rechaza en el borde en
  // vez de mostrarle trabajo sin acciones disponibles.
  it("rechaza a OPERADOR, que no puede resolver ninguna fila", async () => {
    await expect(
      getPendingIdentityQueue({ role: "OPERADOR", userId: "u-7" }),
    ).rejects.toBeInstanceOf(PendingIdentityQueueForbiddenError);

    expect(repo.listPendingIdentityQueue).not.toHaveBeenCalled();
  });

  // Los tres grupos tienen que PARTIR el conjunto de roles. Si mañana se
  // agrega uno, este test lo obliga a elegir bando en vez de heredar la cola
  // —o el rechazo— por omisión y sin que nadie lo note.
  it("clasifica a todos los roles del sistema, sin huérfanos", () => {
    const clasificados = ["SUPERADMIN", "ADMIN", "SUPERVISOR", "BODEGA", "OPERADOR"];

    expect([...clasificados].sort()).toEqual([...USER_ROLES].sort());
  });

  it("propaga cursor y take sin reinterpretarlos", async () => {
    await getPendingIdentityQueue({
      role: "ADMIN",
      userId: "u-1",
      cursor: "cursor-op",
      take: 5,
    });

    expect(repo.listPendingIdentityQueue).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "cursor-op", take: 5 }),
    );
  });

  // La autoridad se comprueba ANTES de consultar. Hoy los cinco roles pueden,
  // así que este caso no lo alcanza ninguno: existe para el día que se agregue
  // un rol nuevo, que es justamente cuando un permiso implícito se convierte
  // en una fuga que nadie escribió.
  it("rechaza un rol sin autoridad ANTES de tocar el repositorio", async () => {
    const intruder = "AUDITOR_EXTERNO" as unknown as SessionRole;

    await expect(
      getPendingIdentityQueue({ role: intruder, userId: "u-9" }),
    ).rejects.toBeInstanceOf(PendingIdentityQueueForbiddenError);

    expect(repo.listPendingIdentityQueue).not.toHaveBeenCalled();
  });

  // Ningún otro test mira el valor devuelto: sin esto, mutar el cuerpo para
  // devolver una página fabricada pasa la suite entera.
  it("devuelve la página del repositorio tal cual", async () => {
    const page = {
      items: [{ productId: "p-1", productName: "Dipirona", productCode: "C1", pendingCount: 2 }],
      nextCursor: "cursor-siguiente",
    };
    repo.listPendingIdentityQueue.mockResolvedValue(page);

    await expect(getPendingIdentityQueue({ role: "ADMIN", userId: "u-1" })).resolves.toBe(page);
  });

  // El repositorio lee `ownerId: undefined` como cola GLOBAL, así que un
  // `userId` vacío en un rol acotado tiene que fallar, NUNCA ensanchar.
  //
  // Hoy NINGÚN rol admitido en esta cola es acotado: los tres de gerencia y
  // bodega leen todo, y a OPERADOR se lo rechaza antes por no poder resolver
  // ninguna fila. La guarda queda igual, y esta prueba la ejerce forzando el
  // rol, porque el día que se agregue un rol acotado el olvido sería una fuga
  // silenciosa: la cola entera servida a quien debía ver solo lo suyo.
  it("falla en vez de ensanchar el alcance cuando falta el userId", async () => {
    await expect(
      getPendingIdentityQueue({ role: "OPERADOR_ACOTADO" as never, userId: "" }),
    ).rejects.toThrow();

    expect(repo.listPendingIdentityQueue).not.toHaveBeenCalled();
  });

  // Los defaults son del repositorio (`clampTake`, `decodeQueueCursor`). El
  // servicio no puede adelantarse a fijarlos, ni agregar campos al llamado.
  it("no inventa defaults ni campos extra", async () => {
    await getPendingIdentityQueue({ role: "ADMIN", userId: "u-1" });

    expect(repo.listPendingIdentityQueue).toHaveBeenCalledWith({
      ownerId: undefined,
      cursor: undefined,
      take: undefined,
    });
    expect(repo.listPendingIdentityQueue).toHaveBeenCalledTimes(1);
  });

  // Es una LECTURA. Ninguna rama puede escribir, ni la autorizada ni la
  // rechazada: la cola se deriva del estado actual y no marca nada.
  it("no escribe nada: ni la consulta autorizada ni el rechazo", async () => {
    await getPendingIdentityQueue({ role: "BODEGA", userId: "u-7" });
    await expect(
      getPendingIdentityQueue({
        role: "AUDITOR_EXTERNO" as unknown as SessionRole,
        userId: "u-9",
      }),
    ).rejects.toBeInstanceOf(PendingIdentityQueueForbiddenError);

    expect(prismaMock.pending.update).not.toHaveBeenCalled();
    expect(prismaMock.pending.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});
