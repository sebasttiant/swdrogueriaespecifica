import { beforeEach, describe, expect, it, vi } from "vitest";

// --------------------------------------------------------------------------
// `reconcilePendingClaimsForProduct` rebuilds every open promise of a product
// against the physical shelf. It is mostly a CLAMP, but not only: a pending
// invoiced without stock (`invoicedQuantity > inventoryReadyQuantity`) gets its
// reservation target from what was invoiced, so when the shelf has units the
// rebuild RAISES it from ESPERANDO into DISPONIBLE_*. That is an availability
// transition like any other and must enqueue the same canonical notice, in the
// same transaction. A clamp never does: lowering what is ready is not news.
//
// Recipient resolution and dedupe belong to the outbox service and have their
// own tests; here the contract is WHEN this path asks for the notice.
// --------------------------------------------------------------------------

const { tx, repo, outbox } = vi.hoisted(() => ({
  tx: {
    $queryRaw: vi.fn(),
    pending: { findMany: vi.fn(), update: vi.fn() },
    productBatch: { findMany: vi.fn() },
    pendingInventoryReservation: { aggregate: vi.fn() },
    missingItem: { findFirst: vi.fn(), update: vi.fn() },
  },
  repo: {
    lockProductBatches: vi.fn(),
    releasePendingReservations: vi.fn(),
    reserveBatchForPending: vi.fn(),
    stockByProduct: vi.fn(),
  },
  outbox: { enqueuePendingAvailabilityNotification: vi.fn() },
}));

vi.mock("@/server/repositories/product-batch.repository", () => repo);
vi.mock("@/server/repositories/missing-item.repository", () => ({
  createMissingItem: vi.fn().mockResolvedValue({ id: "miss-1" }),
}));
vi.mock("@/server/services/notification-outbox.service", () => outbox);

import { reconcilePendingClaimsForProduct } from "./pending-claim-reconcile.service";

type OpenPending = {
  id: string;
  quantity: number;
  deliveredQuantity: number;
  invoicedQuantity: number;
  inventoryReadyQuantity: number;
  reservedInventoryQuantity: number;
  availabilityStatus: string;
};

function openPending(overrides: Partial<OpenPending> = {}): OpenPending {
  return {
    id: "pend-1",
    quantity: 10,
    deliveredQuantity: 0,
    invoicedQuantity: 0,
    inventoryReadyQuantity: 0,
    reservedInventoryQuantity: 0,
    availabilityStatus: "ESPERANDO",
    ...overrides,
  };
}

/** One free batch with `units` on the shelf, and these open pendings. */
function shelf(units: number, pendings: OpenPending[]) {
  repo.stockByProduct.mockResolvedValue(units);
  tx.productBatch.findMany.mockResolvedValue(units > 0 ? [{ id: "batch-1", quantity: units }] : []);
  tx.pending.findMany.mockResolvedValue(pendings);
}

const writeAudit = vi.fn();

function reconcile() {
  return reconcilePendingClaimsForProduct(tx as never, {
    productId: "prod-1",
    actorId: "adm-1",
    writeAudit,
    reason: "test",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  tx.$queryRaw.mockResolvedValue([]);
  tx.pendingInventoryReservation.aggregate.mockResolvedValue({ _sum: { quantity: 0 } });
  tx.missingItem.findFirst.mockResolvedValue(null);
  outbox.enqueuePendingAvailabilityNotification.mockResolvedValue({ id: "outbox-1" });
});

describe("reconcilePendingClaimsForProduct · availability notice", () => {
  it("raising an invoiced-without-stock pending to partial enqueues the partial notice in the same tx", async () => {
    shelf(100, [openPending({ invoicedQuantity: 4 })]);

    await reconcile();

    expect(tx.pending.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ inventoryReadyQuantity: 4, availabilityStatus: "DISPONIBLE_PARCIAL" }),
      }),
    );
    expect(outbox.enqueuePendingAvailabilityNotification).toHaveBeenCalledTimes(1);
    expect(outbox.enqueuePendingAvailabilityNotification).toHaveBeenCalledWith(
      { pendingId: "pend-1", availabilityStatus: "DISPONIBLE_PARCIAL" },
      tx,
    );
    // The notice describes the state already written, never a future one.
    expect(tx.pending.update.mock.invocationCallOrder[0]).toBeLessThan(
      outbox.enqueuePendingAvailabilityNotification.mock.invocationCallOrder[0]!,
    );
  });

  it("raising it to complete enqueues the full notice", async () => {
    shelf(100, [openPending({ invoicedQuantity: 10 })]);

    await reconcile();

    expect(outbox.enqueuePendingAvailabilityNotification).toHaveBeenCalledWith(
      { pendingId: "pend-1", availabilityStatus: "DISPONIBLE_COMPLETO" },
      tx,
    );
  });

  it("a raise that stays inside an available state still asks for its notice (deduped downstream)", async () => {
    // Partial 2 → partial 6: ready rose, so the outbox is asked; the state is
    // the transition key, so a stored partial notice is reused, not duplicated.
    shelf(100, [
      openPending({
        invoicedQuantity: 6,
        inventoryReadyQuantity: 2,
        reservedInventoryQuantity: 2,
        availabilityStatus: "DISPONIBLE_PARCIAL",
      }),
    ]);

    await reconcile();

    expect(outbox.enqueuePendingAvailabilityNotification).toHaveBeenCalledWith(
      { pendingId: "pend-1", availabilityStatus: "DISPONIBLE_PARCIAL" },
      tx,
    );
  });

  it("a clamp that lowers what is ready enqueues nothing, even if it stays available", async () => {
    shelf(4, [
      openPending({
        inventoryReadyQuantity: 10,
        reservedInventoryQuantity: 10,
        availabilityStatus: "DISPONIBLE_COMPLETO",
      }),
    ]);

    await reconcile();

    expect(tx.pending.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ inventoryReadyQuantity: 4, availabilityStatus: "DISPONIBLE_PARCIAL" }),
      }),
    );
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("a clamp down to nothing enqueues nothing", async () => {
    shelf(0, [
      openPending({ inventoryReadyQuantity: 3, reservedInventoryQuantity: 3, availabilityStatus: "DISPONIBLE_PARCIAL" }),
    ]);

    await reconcile();

    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("an invoiced-without-stock pending with an empty shelf stays waiting and enqueues nothing", async () => {
    shelf(0, [openPending({ invoicedQuantity: 4 })]);

    await reconcile();

    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("an unchanged pending is skipped entirely: a second run asks for nothing", async () => {
    shelf(100, [
      openPending({
        invoicedQuantity: 4,
        inventoryReadyQuantity: 4,
        reservedInventoryQuantity: 4,
        availabilityStatus: "DISPONIBLE_PARCIAL",
      }),
    ]);

    await reconcile();

    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("only the pending whose ready rose asks for a notice", async () => {
    shelf(6, [
      // Oldest keeps its 5 (FIFO), unchanged; the invoiced one gets the last unit.
      openPending({
        id: "old",
        inventoryReadyQuantity: 5,
        reservedInventoryQuantity: 5,
        availabilityStatus: "DISPONIBLE_PARCIAL",
      }),
      openPending({ id: "invoiced", invoicedQuantity: 3 }),
    ]);

    await reconcile();

    expect(outbox.enqueuePendingAvailabilityNotification).toHaveBeenCalledTimes(1);
    expect(outbox.enqueuePendingAvailabilityNotification).toHaveBeenCalledWith(
      { pendingId: "invoiced", availabilityStatus: "DISPONIBLE_PARCIAL" },
      tx,
    );
  });
});
