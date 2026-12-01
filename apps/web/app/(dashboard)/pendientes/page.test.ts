import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionRole } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({
  requireCapability: vi.fn(),
  listArrivalNotices: vi.fn(),
  arrivalNoticesLive: vi.fn(),
  seesCustomerIdentityOf: vi.fn(),
}));

vi.mock("@/lib/auth/require-role", () => ({
  requireCapability: mocks.requireCapability,
}));
// Real permission matrix; the per-row identity rule is observed, not replaced.
vi.mock("@/lib/auth/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/permissions")>();
  mocks.seesCustomerIdentityOf.mockImplementation(actual.seesCustomerIdentityOf);
  return { ...actual, seesCustomerIdentityOf: mocks.seesCustomerIdentityOf };
});
vi.mock("@/server/services/arrival-notice.service", () => ({
  listArrivalNotices: mocks.listArrivalNotices,
}));
vi.mock("@/features/pendientes/arrival-notices-live", () => ({
  ArrivalNoticesLive: (props: unknown) => {
    mocks.arrivalNoticesLive(props);
    return null;
  },
}));
vi.mock("@/server/services/product.service", () => ({
  getProducts: vi.fn().mockResolvedValue({ items: [] }),
}));
vi.mock("@/server/services/pending.service", () => ({
  getPendings: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
  getUsedZones: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/app/_components/app-shell/page-header", () => ({ PageHeader: () => null }));
vi.mock("@/app/_components/ui/card", () => ({
  Card: ({ children }: { children: unknown }) => children,
  CardTitle: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/features/pendientes/pending-form", () => ({ PendingForm: () => null }));
vi.mock("@/features/pendientes/pending-list", () => ({ PendingList: () => null }));
vi.mock("@/features/pendientes/pending-compact-list", () => ({ PendingCompactList: () => null }));
vi.mock("@/features/pendientes/pending-review-filters", () => ({
  PendingReviewFilters: () => null,
}));

import PendientesPage from "./page";

// --------------------------------------------------------------------------
// The FIRST paint of the arrival notices must show the same audience the
// 15-second poll shows (decision S2: creator and supervision). Before this,
// the page queried without a role, so supervision saw only its own notices
// until the first poll silently widened the list.
// --------------------------------------------------------------------------

const ownNotice = {
  pendingId: "pend-own",
  ownerId: "sup-1",
  productName: "Amoxicilina",
  quantity: 3,
  readyQuantity: 3,
  availabilityStatus: "DISPONIBLE_COMPLETO" as const,
  customerName: "Doña Marta",
  noticedAt: new Date("2026-11-30T12:00:00.000Z"),
};
const foreignNotice = {
  ...ownNotice,
  pendingId: "pend-foreign",
  ownerId: "seller-2",
  availabilityStatus: "LLEGO_BODEGA" as const,
  readyQuantity: 0,
  customerName: "Don Pedro",
};

async function paint(role: SessionRole, id: string) {
  mocks.requireCapability.mockResolvedValue({ user: { id, role } });
  const page = await PendientesPage({ searchParams: Promise.resolve({}) });
  renderToStaticMarkup(page);
  const props = mocks.arrivalNoticesLive.mock.calls.at(-1)?.[0] as {
    initialNotices: Array<Record<string, unknown>>;
    canViewCustomerIdentity: boolean;
  };
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listArrivalNotices.mockResolvedValue([]);
});

describe("PendientesPage · initial arrival notices", () => {
  it.each([
    ["SUPERVISOR", "sup-1"],
    ["ADMIN", "admin-1"],
    ["OPERADOR", "seller-1"],
    ["BODEGA", "store-1"],
  ] as const)("%s queries with its session id AND session role", async (role, id) => {
    await paint(role, id);

    expect(mocks.listArrivalNotices).toHaveBeenCalledTimes(1);
    expect(mocks.listArrivalNotices).toHaveBeenCalledWith(id, { role });
  });

  it("hands the notices to the polling component, which keeps the 15 s refresh", async () => {
    mocks.listArrivalNotices.mockResolvedValue([ownNotice]);

    const props = await paint("SUPERVISOR", "sup-1");

    expect(mocks.arrivalNoticesLive).toHaveBeenCalledTimes(1);
    expect(props.initialNotices.map((n) => n.pendingId)).toEqual(["pend-own"]);
  });

  it("decides customer identity per row with the row's owner, like the poll", async () => {
    mocks.listArrivalNotices.mockResolvedValue([ownNotice, foreignNotice]);

    await paint("SUPERVISOR", "sup-1");

    expect(mocks.seesCustomerIdentityOf).toHaveBeenCalledWith("SUPERVISOR", "sup-1", "sup-1");
    expect(mocks.seesCustomerIdentityOf).toHaveBeenCalledWith("SUPERVISOR", "sup-1", "seller-2");
  });

  it("hides a foreign row's customer when the rule says no", async () => {
    mocks.listArrivalNotices.mockResolvedValue([ownNotice, foreignNotice]);
    mocks.seesCustomerIdentityOf.mockImplementation(
      (_role: SessionRole, viewerId: string, ownerId: string | null) => ownerId === viewerId,
    );

    const props = await paint("SUPERVISOR", "sup-1");

    expect(props.initialNotices.map((n) => n.customerName)).toEqual(["Doña Marta", null]);
  });

  it("never ships the owner id to the client component", async () => {
    mocks.listArrivalNotices.mockResolvedValue([ownNotice, foreignNotice]);

    const props = await paint("SUPERVISOR", "sup-1");

    for (const notice of props.initialNotices) {
      expect(notice).not.toHaveProperty("ownerId");
    }
  });
});
