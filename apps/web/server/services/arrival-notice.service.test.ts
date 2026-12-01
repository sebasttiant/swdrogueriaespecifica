import { beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "@/lib/generated/prisma/client";
import { USER_ROLES } from "@/lib/auth/permissions";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: { $queryRaw: vi.fn() },
}));

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaMock }));

import {
  arrivalNoticeAudienceFor,
  countArrivalNotices,
  listArrivalNotices,
} from "./arrival-notice.service";

// --------------------------------------------------------------------------
// Who is told that a pending's goods arrived, and which events count.
//
// Decision S2: the CREATOR and SUPERVISION. Supervision is the role axis that
// operates the whole queue (`canManageAllPendings`); merely READING the whole
// queue (`canReadAllPendings`, which OPERADOR and BODEGA hold) must NOT inherit
// another seller's notice.
//
// The SQL itself is verified against real PostgreSQL in `tests/postgres`; here
// the contract is the query the service builds: who is filtered, which events
// are paired with which availability state, and that the bar's count and the
// screen's list share exactly the same visibility predicate.
// --------------------------------------------------------------------------

type QueryCall = { sql: string; values: unknown[] };

/** Flattens the tagged-template call (including nested fragments) into SQL. */
function queryAt(index: number): QueryCall {
  const [strings, ...values] = prismaMock.$queryRaw.mock.calls[index] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  const flat = Prisma.sql(strings, ...values);
  return { sql: flat.sql.replace(/\s+/g, " "), values: flat.values };
}

/** The shared visibility predicate: from the outbox join to the end of WHERE. */
function visibilityOf(sql: string): string {
  const start = sql.indexOf("JOIN notification_outbox");
  const endMarkers = [" GROUP BY", " ORDER BY", " LIMIT"]
    .map((marker) => sql.indexOf(marker, start))
    .filter((position) => position >= 0);
  const end = endMarkers.length > 0 ? Math.min(...endMarkers) : sql.length;
  return sql.slice(start, end).trim();
}

const SUPERVISION = ["SUPERADMIN", "ADMIN", "SUPERVISOR"] as const;
const OWN_ONLY = ["OPERADOR", "BODEGA"] as const;

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$queryRaw.mockResolvedValue([]);
});

describe("arrivalNoticeAudienceFor", () => {
  it.each(SUPERVISION)("%s is supervision: sees every creator's notices", (role) => {
    expect(arrivalNoticeAudienceFor(role)).toBe("supervised");
  });

  it.each(OWN_ONLY)(
    "%s reads the whole queue but only receives its own notices",
    (role) => {
      expect(arrivalNoticeAudienceFor(role)).toBe("own");
    },
  );

  it("an unknown role fails closed to the creator's own notices", () => {
    expect(arrivalNoticeAudienceFor(undefined)).toBe("own");
  });

  it("covers every role in the matrix", () => {
    expect([...SUPERVISION, ...OWN_ONLY].sort()).toEqual([...USER_ROLES].sort());
  });
});

describe("listArrivalNotices · audience", () => {
  it("the creator (OPERADOR) is filtered by owner AND recipient", async () => {
    await listArrivalNotices("seller-1", { role: "OPERADOR" });

    const { sql, values } = queryAt(0);
    expect(sql).toContain('p."createdById" = ?');
    expect(sql).toContain('n."recipientId" = ?');
    expect(values.filter((value) => value === "seller-1")).toHaveLength(2);
  });

  it("an unrelated operator never queries other creators' pendings", async () => {
    await listArrivalNotices("other-seller", { role: "OPERADOR" });

    const { values } = queryAt(0);
    expect(values).toContain("other-seller");
    expect(values).not.toContain("seller-1");
  });

  it("without a role the query stays creator-scoped (fail closed)", async () => {
    await listArrivalNotices("seller-1");

    const { sql } = queryAt(0);
    expect(sql).toContain('p."createdById" = ?');
    expect(sql).toContain('n."recipientId" = ?');
  });

  it("supervision sees notices of every creator, not only its own", async () => {
    await listArrivalNotices("sup-1", { role: "SUPERVISOR" });

    const { sql, values } = queryAt(0);
    expect(sql).not.toContain('p."createdById" = ?');
    expect(sql).not.toContain('n."recipientId" = ?');
    expect(values).not.toContain("sup-1");
  });

  it("returns the owner of each notice so identity can be decided per row", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      {
        id: "pend-1",
        ownerId: "seller-1",
        quantity: 3,
        inventoryReadyQuantity: 0,
        availabilityStatus: "LLEGO_BODEGA",
        customerName: "Doña Marta",
        productName: "Amoxicilina",
        noticedAt: new Date("2026-11-30T12:00:00.000Z"),
      },
    ]);

    const [notice] = await listArrivalNotices("sup-1", { role: "SUPERVISOR" });

    expect(notice).toMatchObject({
      pendingId: "pend-1",
      ownerId: "seller-1",
      availabilityStatus: "LLEGO_BODEGA",
      readyQuantity: 0,
    });
  });
});

describe("listArrivalNotices · which events are visible", () => {
  it("surfaces the warehouse-arrival event, paired with LLEGO_BODEGA", async () => {
    await listArrivalNotices("seller-1", { role: "OPERADOR" });

    const { sql, values } = queryAt(0);
    expect(values).toContain("pending.arrival.warehouse");
    expect(sql).toMatch(
      /p\."availabilityStatus"::text = 'LLEGO_BODEGA' AND n\."eventType" = \?/,
    );
  });

  it("keeps availability events paired with the DISPONIBLE states", async () => {
    await listArrivalNotices("seller-1", { role: "OPERADOR" });

    const { sql, values } = queryAt(0);
    expect(values).toEqual(
      expect.arrayContaining([
        "pending.availability.partial",
        "pending.availability.full",
      ]),
    );
    expect(sql).toMatch(
      /p\."availabilityStatus"::text IN \( 'DISPONIBLE_PARCIAL', 'DISPONIBLE_COMPLETO' \) AND n\."eventType" IN \( \?, \? \)/,
    );
  });

  it.each(["OPERADOR", "SUPERVISOR"] as const)(
    "closed and delivered pendings stay excluded for %s",
    async (role) => {
      await listArrivalNotices("viewer-1", { role });

      const { sql } = queryAt(0);
      expect(sql).toContain("p.status::text IN ('PENDIENTE', 'PARCIAL')");
    },
  );

  it("one row per pending: events never duplicate a notice", async () => {
    await listArrivalNotices("sup-1", { role: "SUPERVISOR" });

    expect(queryAt(0).sql).toContain("GROUP BY p.id");
  });

  it("still rejects a non-positive limit", async () => {
    await expect(listArrivalNotices("seller-1", { limit: 0 })).rejects.toThrow(RangeError);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("countArrivalNotices · same set as the list", () => {
  it.each(["OPERADOR", "BODEGA", "SUPERVISOR", "ADMIN"] as const)(
    "%s: the count shares the list's visibility predicate",
    async (role) => {
      await listArrivalNotices("viewer-1", { role });
      await countArrivalNotices("viewer-1", { role });

      const list = queryAt(0);
      const count = queryAt(1);
      expect(visibilityOf(count.sql)).toBe(visibilityOf(list.sql));
      expect(count.sql).toContain("COUNT(DISTINCT p.id)");
    },
  );

  it("without a role the count stays creator-scoped (fail closed)", async () => {
    await countArrivalNotices("seller-1");

    expect(queryAt(0).sql).toContain('p."createdById" = ?');
  });

  it("returns a plain number, never a bigint", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ total: BigInt(2) }]);

    await expect(countArrivalNotices("sup-1", { role: "SUPERVISOR" })).resolves.toBe(2);
  });
});
