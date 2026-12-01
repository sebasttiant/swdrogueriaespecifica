import { beforeEach, describe, expect, it, vi } from "vitest";

// --------------------------------------------------------------------------
// Who receives a pending's notice when the pending has NO creator.
//
// Decision S2 is "creator AND supervisors". Supervision reads every creator's
// notices through `arrivalNoticeAudienceFor`, but it can only read a notice that
// EXISTS: an ownerless pending used to get no event at all, so nobody was ever
// told that it could be invoiced. The outbox row needs a recipient, so the
// event is addressed to each active supervisor instead of to a creator that
// does not exist. A creator-only audience still has nobody to notify.
// --------------------------------------------------------------------------

const { client } = vi.hoisted(() => ({
  client: {
    pending: { findUnique: vi.fn() },
    user: { findMany: vi.fn() },
    notificationOutbox: { findUnique: vi.fn(), create: vi.fn() },
  },
}));

vi.mock("@/lib/db/prisma", () => ({ prisma: client }));

import {
  enqueuePendingArrivalNotification,
  enqueuePendingAvailabilityNotification,
} from "./notification-outbox.service";

function pendingOwnedBy(createdById: string | null, id = "pend-1") {
  client.pending.findUnique.mockResolvedValue({ id, createdById });
}

function recipients(): string[] {
  return client.notificationOutbox.create.mock.calls.map(
    ([args]) => (args as { data: { recipientId: string } }).data.recipientId,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  client.notificationOutbox.findUnique.mockResolvedValue(null);
  client.notificationOutbox.create.mockImplementation(({ data }) =>
    Promise.resolve({ id: `outbox-${data.recipientId}`, ...data }),
  );
  client.user.findMany.mockResolvedValue([]);
});

describe("enqueuePendingAvailabilityNotification · recipients", () => {
  it("a pending with a creator notifies only the creator (unchanged)", async () => {
    pendingOwnedBy("seller-1");

    const event = await enqueuePendingAvailabilityNotification({
      pendingId: "pend-1",
      availabilityStatus: "DISPONIBLE_COMPLETO",
    });

    expect(recipients()).toEqual(["seller-1"]);
    expect(event?.recipientId).toBe("seller-1");
    // Supervision reads the creator's notice through the audience predicate;
    // it never needs its own copy of an owned pending's event.
    expect(client.user.findMany).not.toHaveBeenCalled();
  });

  it("an ownerless pending is addressed to every active supervisor", async () => {
    pendingOwnedBy(null);
    client.user.findMany.mockResolvedValue([{ id: "admin-1" }, { id: "sup-1" }]);

    await enqueuePendingAvailabilityNotification({
      pendingId: "pend-1",
      availabilityStatus: "DISPONIBLE_PARCIAL",
    });

    expect(recipients()).toEqual(["admin-1", "sup-1"]);
    for (const [args] of client.notificationOutbox.create.mock.calls) {
      expect((args as { data: unknown }).data).toMatchObject({
        eventType: "pending.availability.partial",
        aggregateType: "Pending",
        aggregateId: "pend-1",
        // Same canonical transition key as a creator's notice: a repeated
        // transition collides on the unique index per supervisor.
        transitionKey: "DISPONIBLE_PARCIAL",
      });
    }
  });

  it("supervision is the canManageAllPendings axis, active and not archived", async () => {
    pendingOwnedBy(null);

    await enqueuePendingAvailabilityNotification({
      pendingId: "pend-1",
      availabilityStatus: "DISPONIBLE_COMPLETO",
    });

    expect(client.user.findMany).toHaveBeenCalledTimes(1);
    const [query] = client.user.findMany.mock.calls[0] as [
      { where: { active: boolean; archivedAt: null; role: { in: string[] } } },
    ];
    expect(query.where.active).toBe(true);
    expect(query.where.archivedAt).toBeNull();
    // OPERADOR and BODEGA read the whole queue but must not inherit the notice.
    expect([...query.where.role.in].sort()).toEqual(["ADMIN", "SUPERADMIN", "SUPERVISOR"]);
  });

  it("an ownerless pending returns null: there is no creator's notice", async () => {
    pendingOwnedBy(null);
    client.user.findMany.mockResolvedValue([{ id: "sup-1" }]);

    const event = await enqueuePendingAvailabilityNotification({
      pendingId: "pend-1",
      availabilityStatus: "DISPONIBLE_COMPLETO",
    });

    expect(recipients()).toEqual(["sup-1"]);
    expect(event).toBeNull();
  });

  it("a repeated transition of an ownerless pending creates nothing new", async () => {
    pendingOwnedBy(null);
    client.user.findMany.mockResolvedValue([{ id: "sup-1" }]);
    const stored = new Map<string, unknown>();
    client.notificationOutbox.findUnique.mockImplementation(({ where }) => {
      const key = JSON.stringify(where);
      return Promise.resolve(stored.get(key) ?? null);
    });
    client.notificationOutbox.create.mockImplementation(({ data }) => {
      const row = { id: `outbox-${data.recipientId}`, ...data };
      stored.set(
        JSON.stringify({
          recipientId_aggregateType_aggregateId_transitionKey: {
            recipientId: data.recipientId,
            aggregateType: data.aggregateType,
            aggregateId: data.aggregateId,
            transitionKey: data.transitionKey,
          },
        }),
        row,
      );
      return Promise.resolve(row);
    });

    const input = { pendingId: "pend-1", availabilityStatus: "DISPONIBLE_COMPLETO" as const };
    await enqueuePendingAvailabilityNotification(input);
    await enqueuePendingAvailabilityNotification(input);

    expect(client.notificationOutbox.create).toHaveBeenCalledTimes(1);
  });

  it("an ownerless pending with no active supervisor enqueues nothing", async () => {
    pendingOwnedBy(null);

    const event = await enqueuePendingAvailabilityNotification({
      pendingId: "pend-1",
      availabilityStatus: "DISPONIBLE_COMPLETO",
    });

    expect(event).toBeNull();
    expect(client.notificationOutbox.create).not.toHaveBeenCalled();
  });

  it("a pending that does not exist enqueues nothing", async () => {
    client.pending.findUnique.mockResolvedValue(null);

    const event = await enqueuePendingAvailabilityNotification({
      pendingId: "missing",
      availabilityStatus: "DISPONIBLE_COMPLETO",
    });

    expect(event).toBeNull();
    expect(client.user.findMany).not.toHaveBeenCalled();
    expect(client.notificationOutbox.create).not.toHaveBeenCalled();
  });

  it("writes through the caller's transaction client", async () => {
    const tx = {
      pending: { findUnique: vi.fn().mockResolvedValue({ id: "pend-1", createdById: null }) },
      user: { findMany: vi.fn().mockResolvedValue([{ id: "sup-1" }]) },
      notificationOutbox: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "outbox-tx" }),
      },
    };

    await enqueuePendingAvailabilityNotification(
      { pendingId: "pend-1", availabilityStatus: "DISPONIBLE_COMPLETO" },
      tx as never,
    );

    expect(tx.user.findMany).toHaveBeenCalledTimes(1);
    expect(tx.notificationOutbox.create).toHaveBeenCalledTimes(1);
    expect(client.user.findMany).not.toHaveBeenCalled();
    expect(client.notificationOutbox.create).not.toHaveBeenCalled();
  });
});

describe("enqueuePendingArrivalNotification · recipients", () => {
  it("a pending with a creator notifies only the creator (unchanged)", async () => {
    pendingOwnedBy("seller-1");

    const event = await enqueuePendingArrivalNotification("pend-1");

    expect(recipients()).toEqual(["seller-1"]);
    expect(event?.recipientId).toBe("seller-1");
    expect(client.user.findMany).not.toHaveBeenCalled();
  });

  it("an ownerless pending's warehouse arrival reaches every active supervisor", async () => {
    pendingOwnedBy(null);
    client.user.findMany.mockResolvedValue([{ id: "sup-1" }, { id: "sup-2" }]);

    const event = await enqueuePendingArrivalNotification("pend-1");

    expect(event).toBeNull();
    expect(recipients()).toEqual(["sup-1", "sup-2"]);
    expect(client.notificationOutbox.create.mock.calls[0]![0]).toMatchObject({
      data: { eventType: "pending.arrival.warehouse", transitionKey: "LLEGO_BODEGA" },
    });
  });
});
