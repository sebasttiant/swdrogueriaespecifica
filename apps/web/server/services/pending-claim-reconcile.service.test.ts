import { beforeEach, describe, expect, it, vi } from "vitest";

// --------------------------------------------------------------------------
// `reconcilePendingClaimsForProduct` only TRIMS and RELEASES (S8). Adjustments,
// the invariant repair and the `reconcile-pending-claims` tool call it; none of
// them may reserve stock for a pending or raise its availability. The only path
// that enables a pending is an explicit warehouse entry (S2).
//
// Superseded contract: a pending invoiced without stock used to take its
// reservation target from `invoicedQuantity` and be RAISED into DISPONIBLE_*
// with an availability notice. That claimed historical batch stock and is gone.
// --------------------------------------------------------------------------

type Row = {
  id: string;
  pendingId: string;
  batchId: string;
  quantity: number;
  batchProductId: string;
  batchQuantity: number;
  usable: boolean;
};

const { tx, repo, outbox } = vi.hoisted(() => ({
  tx: {
    $queryRaw: vi.fn(),
    pending: { findMany: vi.fn(), update: vi.fn() },
    pendingInventoryReservation: { findMany: vi.fn(), delete: vi.fn(), update: vi.fn() },
    missingItem: { findFirst: vi.fn(), update: vi.fn() },
  },
  repo: {
    lockProductBatches: vi.fn(),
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

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: "res-1",
    pendingId: "pend-1",
    batchId: "batch-1",
    quantity: 0,
    batchProductId: "prod-1",
    batchQuantity: 100,
    usable: true,
    ...overrides,
  };
}

/**
 * `units` of physical stock, these open pendings and their live reservations
 * (already in release order: newest pending first).
 */
function shelf(units: number, pendings: OpenPending[], rows: Row[] = []) {
  repo.stockByProduct.mockResolvedValue(units);
  tx.pending.findMany.mockResolvedValue(pendings);
  // First raw query locks the pendings; the second reads the reservations.
  tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
  tx.pendingInventoryReservation.findMany.mockImplementation(({ where }: { where: { batchId: string } }) =>
    Promise.resolve(rows.filter((r) => r.batchId === where.batchId).map((r) => ({ id: r.id, quantity: r.quantity }))),
  );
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
  tx.$queryRaw.mockReset();
  tx.missingItem.findFirst.mockResolvedValue(null);
});

describe("reconcilePendingClaimsForProduct · never claims (S8)", () => {
  it("a waiting invoiced-without-stock pending stays ESPERANDO with nothing reserved and no notice", async () => {
    shelf(100, [openPending({ invoicedQuantity: 4 })]);

    const result = await reconcile();

    expect(result).toEqual({ productId: "prod-1", physicalStock: 100, clampedPendingIds: [] });
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.update).not.toHaveBeenCalled();
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("a promise with no reservation row is released, not claimed from the shelf", async () => {
    shelf(100, [
      openPending({ inventoryReadyQuantity: 4, reservedInventoryQuantity: 4, availabilityStatus: "DISPONIBLE_PARCIAL" }),
    ]);

    const result = await reconcile();

    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: { inventoryReadyQuantity: 0, reservedInventoryQuantity: 0, availabilityStatus: "ESPERANDO" },
    });
    expect(result.clampedPendingIds).toEqual(["pend-1"]);
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("never raises ready above its current value, even with reservations above the counter", async () => {
    shelf(
      100,
      [openPending({ inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_PARCIAL" })],
      [row({ quantity: 5 })],
    );

    await reconcile();

    // The extra 3 reserved units are released; nothing goes up.
    expect(tx.pendingInventoryReservation.update).toHaveBeenCalledWith({ where: { id: "res-1" }, data: { quantity: 2 } });
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: { inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_PARCIAL" },
    });
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("never raises the availability state, even if the stored state was below its counters", async () => {
    shelf(100, [openPending({ inventoryReadyQuantity: 6, reservedInventoryQuantity: 6 })], [row({ quantity: 4 })]);

    await reconcile();

    expect(tx.pending.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ inventoryReadyQuantity: 4, availabilityStatus: "ESPERANDO" }) }),
    );
  });

  it("a backed and unchanged pending is skipped entirely", async () => {
    shelf(
      100,
      [openPending({ inventoryReadyQuantity: 4, reservedInventoryQuantity: 4, availabilityStatus: "DISPONIBLE_PARCIAL" })],
      [row({ quantity: 4 })],
    );

    const result = await reconcile();

    expect(result.clampedPendingIds).toEqual([]);
    expect(tx.pending.update).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.delete).not.toHaveBeenCalled();
    expect(tx.pendingInventoryReservation.update).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });
});

describe("reconcilePendingClaimsForProduct · trims what the shelf no longer backs", () => {
  it("a lot below its reservations is trimmed to its physical quantity, without a notice", async () => {
    shelf(
      4,
      [openPending({ inventoryReadyQuantity: 10, reservedInventoryQuantity: 10, availabilityStatus: "DISPONIBLE_COMPLETO" })],
      [row({ quantity: 10, batchQuantity: 4 })],
    );

    await reconcile();

    expect(tx.pendingInventoryReservation.update).toHaveBeenCalledWith({ where: { id: "res-1" }, data: { quantity: 4 } });
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: { inventoryReadyQuantity: 4, reservedInventoryQuantity: 4, availabilityStatus: "DISPONIBLE_PARCIAL" },
    });
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
    expect(writeAudit).toHaveBeenCalledTimes(1);
  });

  it("an empty lot releases the reservation entirely and the pending goes back to waiting", async () => {
    shelf(
      0,
      [openPending({ inventoryReadyQuantity: 3, reservedInventoryQuantity: 3, availabilityStatus: "DISPONIBLE_PARCIAL" })],
      [row({ quantity: 3, batchQuantity: 0 })],
    );

    await reconcile();

    expect(tx.pendingInventoryReservation.delete).toHaveBeenCalledWith({ where: { id: "res-1" } });
    expect(tx.pending.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ inventoryReadyQuantity: 0, availabilityStatus: "ESPERANDO" }) }),
    );
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("the newest pending is trimmed first; the oldest keeps its units", async () => {
    // Rows arrive newest pending first, as the release order requires.
    shelf(
      3,
      [
        openPending({ id: "old", quantity: 2, inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_COMPLETO" }),
        openPending({ id: "new", quantity: 2, inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_COMPLETO" }),
      ],
      [
        row({ id: "res-new", pendingId: "new", quantity: 2, batchQuantity: 3 }),
        row({ id: "res-old", pendingId: "old", quantity: 2, batchQuantity: 3 }),
      ],
    );

    const result = await reconcile();

    expect(result.clampedPendingIds).toEqual(["new"]);
    expect(tx.pendingInventoryReservation.update).toHaveBeenCalledWith({ where: { id: "res-new" }, data: { quantity: 1 } });
    expect(tx.pending.update).toHaveBeenCalledTimes(1);
  });

  it("caps each pending before the lot trim: an older over-reservation cannot evict a newer valid one", async () => {
    // Lot of 5. The older pending holds a 5-unit row but its counters say 2;
    // the newer pending holds a valid 2-unit row. Capping the older one to 2
    // first leaves 4 reserved on a lot of 5, so nothing else must be trimmed.
    shelf(
      5,
      [
        openPending({ id: "old", quantity: 5, inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_PARCIAL" }),
        openPending({ id: "new", quantity: 2, inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_COMPLETO" }),
      ],
      [
        row({ id: "res-new", pendingId: "new", quantity: 2, batchQuantity: 5 }),
        row({ id: "res-old", pendingId: "old", quantity: 5, batchQuantity: 5 }),
      ],
    );

    const result = await reconcile();

    // Only the older row shrinks, to its own counter; the newer row is kept.
    expect(tx.pendingInventoryReservation.update).toHaveBeenCalledTimes(1);
    expect(tx.pendingInventoryReservation.update).toHaveBeenCalledWith({ where: { id: "res-old" }, data: { quantity: 2 } });
    expect(tx.pendingInventoryReservation.delete).not.toHaveBeenCalled();
    // Neither pending is raised: the older keeps 2 ready, the newer is untouched.
    expect(result.clampedPendingIds).toEqual(["old"]);
    expect(tx.pending.update).toHaveBeenCalledTimes(1);
    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "old" },
      data: { inventoryReadyQuantity: 2, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_PARCIAL" },
    });
    expect(outbox.enqueuePendingAvailabilityNotification).not.toHaveBeenCalled();
  });

  it("a reservation on a lot that cannot back it (quarantine/expired or another product) is released", async () => {
    shelf(
      0,
      [openPending({ inventoryReadyQuantity: 3, reservedInventoryQuantity: 3, availabilityStatus: "DISPONIBLE_PARCIAL" })],
      [row({ id: "res-q", quantity: 2, usable: false }), row({ id: "res-x", batchId: "batch-x", quantity: 1, batchProductId: "prod-x" })],
    );

    await reconcile();

    expect(tx.pendingInventoryReservation.delete).toHaveBeenCalledWith({ where: { id: "res-q" } });
    expect(tx.pendingInventoryReservation.delete).toHaveBeenCalledWith({ where: { id: "res-x" } });
    expect(tx.pending.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 }) }),
    );
  });

  it("keeps delivered units in ready and trims only the live reservation", async () => {
    shelf(
      2,
      [
        openPending({
          quantity: 5,
          deliveredQuantity: 2,
          invoicedQuantity: 2,
          inventoryReadyQuantity: 5,
          reservedInventoryQuantity: 3,
          availabilityStatus: "DISPONIBLE_COMPLETO",
        }),
      ],
      [row({ quantity: 3, batchQuantity: 2 })],
    );

    await reconcile();

    expect(tx.pending.update).toHaveBeenCalledWith({
      where: { id: "pend-1" },
      data: { inventoryReadyQuantity: 4, reservedInventoryQuantity: 2, availabilityStatus: "DISPONIBLE_PARCIAL" },
    });
  });
});
