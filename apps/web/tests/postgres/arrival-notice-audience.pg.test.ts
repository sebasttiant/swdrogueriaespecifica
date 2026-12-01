import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { SessionRole } from "@/lib/auth/session";
import { prisma } from "@/lib/db/prisma";
import {
  countArrivalNotices,
  listArrivalNotices,
} from "@/server/services/arrival-notice.service";
import {
  AGGREGATE_TYPE_PENDING,
  enqueuePendingArrivalNotification,
  enqueuePendingAvailabilityNotification,
  NOTIFICATION_EVENT,
} from "@/server/services/notification-outbox.service";

// --------------------------------------------------------------------------
// Who sees an arrival notice, and which events count — against real SQL.
//
// Decision S2: the CREATOR and SUPERVISION. Supervision is the role axis that
// operates the whole queue (`canManageAllPendings`); OPERADOR and BODEGA read
// the whole queue but must NOT inherit another seller's notice.
//
// The warehouse-arrival event (`pending.arrival.warehouse`) used to be written
// and ignored. It now counts only while the pending is LLEGO_BODEGA, and the
// availability events only while it is DISPONIBLE_*, so one pending is never
// shown twice and a stale event never resurfaces.
//
// These go to PostgreSQL because the contract is a JOIN with a paired
// predicate and an aggregate; a double would agree with anything.
// --------------------------------------------------------------------------

const RUN = randomUUID().slice(0, 8);
const users: Record<"supervisor" | "seller" | "otherSeller" | "warehouse", string> = {
  supervisor: "",
  seller: "",
  otherSeller: "",
  warehouse: "",
};
let productId = "";
const pendings: string[] = [];

type Availability = "ESPERANDO" | "LLEGO_BODEGA" | "DISPONIBLE_PARCIAL" | "DISPONIBLE_COMPLETO";

beforeAll(async () => {
  const create = (key: string, role: SessionRole) =>
    prisma.user.create({
      data: {
        email: `${key}-${RUN}@test.local`,
        name: `${key} ${RUN}`,
        passwordHash: "x",
        role,
      },
    });
  const [supervisor, seller, otherSeller, warehouse, product] = await Promise.all([
    create("supervisor", "SUPERVISOR"),
    create("seller", "OPERADOR"),
    create("other-seller", "OPERADOR"),
    create("warehouse", "BODEGA"),
    prisma.product.create({
      data: { code: `AUD-${RUN}`, name: `Product ${RUN}`, unit: "unidad" },
    }),
  ]);
  users.supervisor = supervisor.id;
  users.seller = seller.id;
  users.otherSeller = otherSeller.id;
  users.warehouse = warehouse.id;
  productId = product.id;
});

afterEach(async () => {
  const ids = pendings.splice(0);
  await prisma.notificationOutbox.deleteMany({ where: { aggregateId: { in: ids } } });
  await prisma.pending.deleteMany({ where: { id: { in: ids } } });
});

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
});

/** Enqueues an event the way the outbox does: addressed to the creator. */
async function notify(pendingId: string, recipientId: string, eventType: string) {
  await prisma.notificationOutbox.create({
    data: {
      aggregateType: AGGREGATE_TYPE_PENDING,
      aggregateId: pendingId,
      recipientId,
      eventType,
      transitionKey: eventType,
      fingerprint: `${pendingId}:${eventType}`,
      payload: {},
    },
  });
}

async function pending(opts: {
  ownerId: string | null;
  availability: Availability;
  status?: "PENDIENTE" | "PARCIAL" | "ENTREGADO" | "CANCELADO";
  events?: string[];
}): Promise<string> {
  const ready = opts.availability.startsWith("DISPONIBLE") ? 10 : 0;
  const row = await prisma.pending.create({
    data: {
      productId,
      quantity: 10,
      promisedAt: new Date("2026-12-01T15:00:00Z"),
      customerName: `Customer ${RUN}`,
      createdById: opts.ownerId,
      purchaseStatus: "SOLICITADO",
      customerStatus: "POR_CONTACTAR",
      status: opts.status ?? "PENDIENTE",
      availabilityStatus: opts.availability,
      inventoryReadyQuantity: ready,
    },
  });
  pendings.push(row.id);
  for (const eventType of opts.events ?? []) {
    if (!opts.ownerId) throw new Error("an ownerless pending is notified through the outbox service");
    await notify(row.id, opts.ownerId, eventType);
  }
  return row.id;
}

const FULL = NOTIFICATION_EVENT.pendingAvailabilityFull;
const PARTIAL = NOTIFICATION_EVENT.pendingAvailabilityPartial;
const WAREHOUSE = NOTIFICATION_EVENT.pendingArrivedWarehouse;

async function visibleTo(viewerId: string, role?: SessionRole) {
  const options = role ? { role } : {};
  const [list, count] = await Promise.all([
    listArrivalNotices(viewerId, options),
    countArrivalNotices(viewerId, options),
  ]);
  return { ids: list.map((notice) => notice.pendingId).sort(), list, count };
}

describe("arrival notices · audience", () => {
  it("supervision sees every creator's notices", async () => {
    const mine = await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [FULL] });
    const theirs = await pending({ ownerId: users.otherSeller, availability: "LLEGO_BODEGA", events: [WAREHOUSE] });

    const seen = await visibleTo(users.supervisor, "SUPERVISOR");

    expect(seen.ids).toEqual([mine, theirs].sort());
    expect(seen.count).toBe(2);
  });

  it("the creator sees its own notice", async () => {
    const mine = await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [FULL] });

    expect((await visibleTo(users.seller, "OPERADOR")).ids).toEqual([mine]);
  });

  it.each([
    ["an unrelated operator", "otherSeller", "OPERADOR"],
    ["the warehouse (reads the whole queue)", "warehouse", "BODEGA"],
  ] as const)("%s does not see another creator's notice", async (_label, viewer, role) => {
    await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [FULL] });
    await pending({ ownerId: users.seller, availability: "LLEGO_BODEGA", events: [WAREHOUSE] });

    const seen = await visibleTo(users[viewer], role);

    expect(seen.ids).toEqual([]);
    expect(seen.count).toBe(0);
  });

  it("without a role even a supervisor id stays creator-scoped (fail closed)", async () => {
    await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [FULL] });

    const seen = await visibleTo(users.supervisor);

    expect(seen.ids).toEqual([]);
    expect(seen.count).toBe(0);
  });
});

// --------------------------------------------------------------------------
// A pending without a creator. It used to get NO event, so supervision never
// saw it. The real outbox service now addresses it to every active supervisor;
// creator-scoped audiences have no creator to match and see nothing.
// --------------------------------------------------------------------------
describe("arrival notices · ownerless pending", () => {
  it("an ownerless available pending reaches supervision, not operators or the warehouse", async () => {
    const id = await pending({ ownerId: null, availability: "DISPONIBLE_COMPLETO" });
    await enqueuePendingAvailabilityNotification({ pendingId: id, availabilityStatus: "DISPONIBLE_COMPLETO" });

    const supervision = await visibleTo(users.supervisor, "SUPERVISOR");
    expect(supervision.ids).toContain(id);
    expect(supervision.list.find((notice) => notice.pendingId === id)).toMatchObject({
      ownerId: null,
      availabilityStatus: "DISPONIBLE_COMPLETO",
    });
    expect(supervision.count).toBe(supervision.list.length);

    for (const [viewer, role] of [
      [users.seller, "OPERADOR"],
      [users.otherSeller, "OPERADOR"],
      [users.warehouse, "BODEGA"],
    ] as const) {
      const seen = await visibleTo(viewer, role);
      expect(seen.ids).not.toContain(id);
      expect(seen.count).toBe(0);
    }
  });

  it("the supervisor is a recipient of the ownerless event; operators are not", async () => {
    const id = await pending({ ownerId: null, availability: "DISPONIBLE_PARCIAL" });
    await enqueuePendingAvailabilityNotification({ pendingId: id, availabilityStatus: "DISPONIBLE_PARCIAL" });

    const recipients = (
      await prisma.notificationOutbox.findMany({ where: { aggregateId: id }, select: { recipientId: true } })
    ).map((row) => row.recipientId);

    expect(recipients).toContain(users.supervisor);
    expect(recipients).not.toContain(users.seller);
    expect(recipients).not.toContain(users.otherSeller);
    expect(recipients).not.toContain(users.warehouse);
  });

  it("repeating the ownerless transition never duplicates the supervisor's event", async () => {
    const id = await pending({ ownerId: null, availability: "DISPONIBLE_COMPLETO" });
    const input = { pendingId: id, availabilityStatus: "DISPONIBLE_COMPLETO" as const };
    await enqueuePendingAvailabilityNotification(input);
    const first = await prisma.notificationOutbox.count({ where: { aggregateId: id } });
    await enqueuePendingAvailabilityNotification(input);

    expect(await prisma.notificationOutbox.count({ where: { aggregateId: id } })).toBe(first);
    expect(
      await prisma.notificationOutbox.count({ where: { aggregateId: id, recipientId: users.supervisor } }),
    ).toBe(1);
  });

  it("an ownerless warehouse arrival reaches supervision only", async () => {
    const id = await pending({ ownerId: null, availability: "LLEGO_BODEGA" });
    await enqueuePendingArrivalNotification(id);

    expect((await visibleTo(users.supervisor, "SUPERVISOR")).ids).toContain(id);
    expect((await visibleTo(users.seller, "OPERADOR")).ids).not.toContain(id);
    expect((await visibleTo(users.warehouse, "BODEGA")).ids).not.toContain(id);
  });

  it("an owned pending still notifies only its creator", async () => {
    const id = await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO" });
    await enqueuePendingAvailabilityNotification({ pendingId: id, availabilityStatus: "DISPONIBLE_COMPLETO" });

    const recipients = (
      await prisma.notificationOutbox.findMany({ where: { aggregateId: id }, select: { recipientId: true } })
    ).map((row) => row.recipientId);
    expect(recipients).toEqual([users.seller]);
  });
});

describe("arrival notices · LLEGO_BODEGA event/status pairing", () => {
  it("surfaces the warehouse arrival with its owner and zero ready", async () => {
    const id = await pending({ ownerId: users.seller, availability: "LLEGO_BODEGA", events: [WAREHOUSE] });

    const [notice] = (await visibleTo(users.seller, "OPERADOR")).list;

    expect(notice).toMatchObject({
      pendingId: id,
      ownerId: users.seller,
      availabilityStatus: "LLEGO_BODEGA",
      readyQuantity: 0,
    });
  });

  it("an availability event does not surface a pending that is only LLEGO_BODEGA", async () => {
    await pending({ ownerId: users.seller, availability: "LLEGO_BODEGA", events: [FULL] });

    const seen = await visibleTo(users.supervisor, "SUPERVISOR");

    expect(seen.ids).toEqual([]);
    expect(seen.count).toBe(0);
  });

  it("a warehouse event alone does not surface an available pending", async () => {
    await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [WAREHOUSE] });

    const seen = await visibleTo(users.supervisor, "SUPERVISOR");

    expect(seen.ids).toEqual([]);
    expect(seen.count).toBe(0);
  });

  it("after the entry loads, the pending is one availability notice, not two", async () => {
    const id = await pending({ ownerId: users.seller, availability: "LLEGO_BODEGA", events: [WAREHOUSE] });
    await prisma.pending.update({
      where: { id },
      data: { availabilityStatus: "DISPONIBLE_COMPLETO", inventoryReadyQuantity: 10 },
    });
    await notify(id, users.seller, FULL);

    for (const [viewer, role] of [
      [users.seller, "OPERADOR"],
      [users.supervisor, "SUPERVISOR"],
    ] as const) {
      const seen = await visibleTo(viewer, role);
      expect(seen.list).toHaveLength(1);
      expect(seen.list[0]).toMatchObject({ pendingId: id, availabilityStatus: "DISPONIBLE_COMPLETO" });
      expect(seen.count).toBe(1);
    }
  });

  it.each(["ENTREGADO", "CANCELADO"] as const)(
    "a %s pending with a warehouse event stays excluded",
    async (status) => {
      await pending({ ownerId: users.seller, availability: "LLEGO_BODEGA", status, events: [WAREHOUSE] });

      expect((await visibleTo(users.supervisor, "SUPERVISOR")).count).toBe(0);
      expect((await visibleTo(users.seller, "OPERADOR")).count).toBe(0);
    },
  );
});

describe("arrival notices · list/count parity", () => {
  it.each([
    ["supervisor", "SUPERVISOR"],
    ["seller", "OPERADOR"],
    ["otherSeller", "OPERADOR"],
    ["warehouse", "BODEGA"],
  ] as const)("%s: the bar's count equals the screen's list", async (viewer, role) => {
    await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [FULL] });
    // Two events on one pending are one notice.
    await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [PARTIAL, FULL] });
    await pending({ ownerId: users.otherSeller, availability: "LLEGO_BODEGA", events: [WAREHOUSE] });
    await pending({ ownerId: users.otherSeller, availability: "ESPERANDO", events: [] });
    await pending({ ownerId: users.seller, availability: "LLEGO_BODEGA", status: "ENTREGADO", events: [WAREHOUSE] });

    const seen = await visibleTo(users[viewer], role);

    expect(seen.count).toBe(seen.list.length);
    expect(new Set(seen.ids).size).toBe(seen.ids.length);
  });

  it("the expected totals per audience", async () => {
    await pending({ ownerId: users.seller, availability: "DISPONIBLE_COMPLETO", events: [PARTIAL, FULL] });
    await pending({ ownerId: users.otherSeller, availability: "LLEGO_BODEGA", events: [WAREHOUSE] });

    expect((await visibleTo(users.supervisor, "SUPERVISOR")).count).toBe(2);
    expect((await visibleTo(users.seller, "OPERADOR")).count).toBe(1);
    expect((await visibleTo(users.otherSeller, "OPERADOR")).count).toBe(1);
    expect((await visibleTo(users.warehouse, "BODEGA")).count).toBe(0);
  });
});
