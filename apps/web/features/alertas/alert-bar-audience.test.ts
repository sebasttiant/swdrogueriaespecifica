/** @vitest-environment jsdom */

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertCounts } from "@/lib/alertas/signature";
import type { SessionRole } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({
  countArrivalNotices: vi.fn(),
  getOperationalAlertsCached: vi.fn(),
}));

vi.mock("@/server/services/arrival-notice.service", () => ({
  countArrivalNotices: mocks.countArrivalNotices,
}));

vi.mock("@/server/services/operational-alerts.service", () => ({
  getOperationalAlertsCached: mocks.getOperationalAlertsCached,
}));

import { AlertBar } from "./alert-bar";

// --------------------------------------------------------------------------
// The arrival chip speaks to the creator AND to supervision (decision S2).
//
// The bar counts with the SESSION role so the service can widen the audience
// for supervision, and the copy must not tell a supervisor that other sellers'
// orders are "yours".
// --------------------------------------------------------------------------

const NO_ALERTS: AlertCounts = {
  expiredBatches: 0,
  criticalBatches: 0,
  warningBatches: 0,
  overdueDeliveries: 0,
  upcomingDeliveries: 0,
  criticalMissing: 0,
  stockoutProducts: 0,
};

async function paint(role: SessionRole, userId = "user-1"): Promise<string> {
  const tree = await AlertBar({ userId, role });
  return tree ? renderToStaticMarkup(tree) : "";
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOperationalAlertsCached.mockResolvedValue(NO_ALERTS);
  mocks.countArrivalNotices.mockResolvedValue(0);
});

describe("AlertBar · arrival audience", () => {
  it.each(["OPERADOR", "BODEGA", "SUPERVISOR", "ADMIN"] as const)(
    "%s counts with its own session id and role",
    async (role) => {
      await paint(role, "viewer-1");

      expect(mocks.countArrivalNotices).toHaveBeenCalledWith("viewer-1", { role });
    },
  );

  it("supervision is told how many orders arrived, without calling them its own", async () => {
    mocks.countArrivalNotices.mockResolvedValue(2);

    const html = await paint("SUPERVISOR");

    expect(html).toContain("Llegaron 2 pedidos");
    expect(html).not.toContain("tuyos");
  });

  it("supervision singular copy", async () => {
    mocks.countArrivalNotices.mockResolvedValue(1);

    const html = await paint("ADMIN");

    expect(html).toContain("Llegó 1 pedido");
    expect(html).not.toContain("tuyo");
  });

  it("the creator keeps the personal copy", async () => {
    mocks.countArrivalNotices.mockResolvedValue(2);

    expect(await paint("OPERADOR")).toContain("Llegaron 2 pedidos tuyos");
  });
});
