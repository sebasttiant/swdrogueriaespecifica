/** @vitest-environment jsdom */

import { createElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listArrivalNoticesAction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/server/actions/arrival-notice.actions", () => ({
  listArrivalNoticesAction: mocks.listArrivalNoticesAction,
}));

import type { ArrivalNotice } from "@/server/services/arrival-notice.service";

import { ArrivalNoticesLive } from "./arrival-notices-live";

// --------------------------------------------------------------------------
// The warehouse-arrival notice is now surfaced (it used to be written and then
// ignored). It says "the box is in the store, not loaded yet": it must NEVER
// read as availability ("Llegó una parte", "0 de 3 disponibles"), because that
// would make the seller promise the customer something the system cannot yet
// invoice.
// --------------------------------------------------------------------------

const POLL_MS = 15_000;

function notice(over: Partial<ArrivalNotice> = {}): ArrivalNotice {
  return {
    pendingId: "pend-1",
    productName: "Amoxicilina",
    quantity: 3,
    readyQuantity: 3,
    availabilityStatus: "DISPONIBLE_COMPLETO",
    customerName: "Doña Marta",
    noticedAt: new Date(Date.UTC(2026, 10, 30, 12, 0, 0)),
    ...over,
  };
}

const warehouse = notice({
  pendingId: "pend-w",
  productName: "Losartán 50mg",
  readyQuantity: 0,
  availabilityStatus: "LLEGO_BODEGA",
});

function renderLive(initial: ArrivalNotice[]) {
  return render(
    createElement(ArrivalNoticesLive, {
      initialNotices: initial,
      canViewCustomerIdentity: true,
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  mocks.listArrivalNoticesAction.mockResolvedValue({ ok: true, notices: [] });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("ArrivalNoticesLive · warehouse arrival", () => {
  it("renders the warehouse arrival as physical arrival, not as availability", () => {
    renderLive([warehouse]);

    const section = screen.getByRole("region", { name: /Llegó a bodega/ });
    expect(section.textContent).toContain("Losartán 50mg");
    expect(section.textContent).toContain("todavía no está cargado al inventario");
    expect(document.body.textContent).not.toContain("Llegó una parte");
    expect(document.body.textContent).not.toMatch(/0 de 3 disponible/);
  });

  it("links to the pending in review, like the availability notices", () => {
    renderLive([warehouse]);

    const link = screen.getByRole("link", { name: /Ver el pendiente/ });
    expect(link.getAttribute("href")).toContain("pend-w");
  });

  it("shows each pending once: availability and warehouse notices are disjoint lists", () => {
    renderLive([notice(), warehouse]);

    expect(screen.getByText(/Ya llegó \(1\)/)).toBeDefined();
    expect(screen.getByRole("region", { name: /Llegó a bodega \(1\)/ })).toBeDefined();
    expect(screen.getAllByText(/Amoxicilina/)).toHaveLength(1);
    expect(screen.getAllByText(/Losartán 50mg/)).toHaveLength(1);
  });

  it("hides the customer when the viewer may not see it", () => {
    render(
      createElement(ArrivalNoticesLive, {
        initialNotices: [warehouse],
        canViewCustomerIdentity: false,
      }),
    );

    expect(document.body.textContent).not.toContain("Doña Marta");
  });

  it("a polled warehouse notice appears without a reload", async () => {
    renderLive([]);
    mocks.listArrivalNoticesAction.mockResolvedValue({
      ok: true,
      notices: [{ ...warehouse, noticedAt: warehouse.noticedAt.getTime() }],
    });

    await vi.advanceTimersByTimeAsync(POLL_MS);

    await waitFor(() =>
      expect(screen.getByRole("region", { name: /Llegó a bodega/ })).toBeDefined(),
    );
  });

  it("renders nothing for the warehouse block when there is no such notice", () => {
    renderLive([notice()]);

    expect(screen.queryByRole("region", { name: /Llegó a bodega/ })).toBeNull();
  });
});
