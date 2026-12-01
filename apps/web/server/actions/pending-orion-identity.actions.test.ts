import { beforeEach, describe, expect, it, vi } from "vitest";

// --------------------------------------------------------------------------
// Orion identity through the PUBLIC pending-capture path.
//
// Unlike `pending.actions.test.ts`, the capture-link service and the domain
// rules run for real here. Only the persistence boundary (repository + Prisma)
// is replaced, and it is seeded with the shape production actually has: one
// Orion number stored under several legacy spellings (`31972`, `A-31972`).
// That is the state that made capture loop on ORION_CONFLICT and that let a
// manual capture mint yet another copy of the same product.
// --------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  checkCapability: vi.fn(),
  requireCapability: vi.fn(),
  registerPending: vi.fn(),
  replayPendingRegistration: vi.fn(),
  findProductById: vi.fn(),
  findOrCreateLaboratory: vi.fn(),
  getProducts: vi.fn(),
  recordAudit: vi.fn(),
  auditContextFromHeaders: vi.fn(),
  findProductByIdentity: vi.fn(),
  findProductsSharingOrionIdentity: vi.fn(),
  applyOrionLink: vi.fn(),
  transaction: vi.fn(),
  txFindUnique: vi.fn(),
  SkuConcurrencyError: class SkuConcurrencyError extends Error {
    constructor() {
      super("identity version did not match the expected one");
      this.name = "SkuConcurrencyError";
    }
  },
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({
  checkCapability: mocks.checkCapability,
  requireCapability: mocks.requireCapability,
}));
vi.mock("@/lib/db/prisma", () => ({
  prisma: { $transaction: mocks.transaction },
}));
vi.mock("@/server/services/audit.service", () => ({
  auditContextFromHeaders: mocks.auditContextFromHeaders,
  recordAudit: mocks.recordAudit,
}));
vi.mock("@/server/services/transactional-audit.service", () => ({
  recordAuditInTransaction: vi.fn(),
}));
vi.mock("@/server/services/pending.service", () => ({
  ManualProductIdentityConflictError: class extends Error {},
  ManualProductNameConflictError: class extends Error {},
  PendingIdempotencyPayloadConflictError: class extends Error {},
  registerPending: mocks.registerPending,
  replayPendingRegistration: mocks.replayPendingRegistration,
}));
vi.mock("@/server/repositories/product.repository", () => ({
  findProductById: mocks.findProductById,
}));
vi.mock("@/server/repositories/laboratory.repository", () => ({
  findOrCreateLaboratory: mocks.findOrCreateLaboratory,
}));
vi.mock("@/server/services/product.service", () => ({
  getProducts: mocks.getProducts,
}));
vi.mock("@/server/repositories/sku-review.repository", () => ({
  applyOrionLink: mocks.applyOrionLink,
  findProductByIdentity: mocks.findProductByIdentity,
  findProductByIdentityCommandKey: vi.fn(),
  findProductsSharingOrionIdentity: mocks.findProductsSharingOrionIdentity,
  insertProvisionalProduct: vi.fn(),
  isUniqueViolation: (error: unknown) =>
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002",
  mintInternalSku: vi.fn(),
  SkuConcurrencyError: mocks.SkuConcurrencyError,
}));
vi.mock("@/lib/observability/pending-log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/observability/pending-log")>();
  return { ...actual, logPendingEvent: vi.fn() };
});

import { createPendingAction } from "./pending.actions";

const PREV = { error: null, ok: false };
const ATTEMPT_UUID = "00000000-0000-4000-8000-000000000002";

// Two legacy copies of the same Orion number, oldest first — the order
// `findProductsSharingOrionIdentity` guarantees.
const LEGACY_PLAIN = {
  id: "prod-plain",
  code: "MAN-PLAIN",
  name: "SEDATIF PC X 40 TABLETAS",
  orionCode: "31972",
  unit: "Caja",
  active: true,
  identityVersion: 2,
  internalSku: null,
};
const LEGACY_DASHED = {
  id: "prod-dashed",
  code: "MAN-DASHED",
  name: "SEDATIF PC CAJA X 40",
  orionCode: "A-31972",
  unit: "Caja",
  active: true,
  identityVersion: 5,
  internalSku: null,
};
const sharingRow = ({ id, code, name, orionCode, unit, active }: typeof LEGACY_PLAIN) => ({
  id,
  code,
  name,
  orionCode,
  unit,
  active,
});

function baseFormData(overrides: Record<string, string>) {
  const data = new FormData();
  data.set("quantity", "2");
  data.set("promisedAt", "2099-01-02T12:00");
  data.set("customerName", "Ana Pérez");
  data.set("customerPhone", "3001234567");
  data.set("idempotencyKey", ATTEMPT_UUID);
  data.set("requestedLaboratoryId", "lab-1");
  data.set("requestedLaboratoryName", "LabTest");
  for (const [key, value] of Object.entries(overrides)) data.set(key, value);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkCapability.mockResolvedValue({
    ok: true,
    session: { user: { id: "op-1", role: "OPERADOR", email: "op1@drogueria.test" } },
  });
  mocks.replayPendingRegistration.mockResolvedValue(null);
  mocks.getProducts.mockResolvedValue({ items: [], nextCursor: null });
  mocks.recordAudit.mockResolvedValue({ ok: true });
  mocks.auditContextFromHeaders.mockResolvedValue({ userId: "op-1" });
  mocks.findOrCreateLaboratory.mockResolvedValue({
    status: "exists",
    laboratory: { id: "lab-1", name: "Lab Test", searchKey: "lab test" },
  });
  mocks.registerPending.mockResolvedValue({
    pending: { id: "pend-1", productId: "prod-plain" },
    missingItem: null,
    createdProduct: null,
    replayed: false,
  });
  mocks.findProductsSharingOrionIdentity.mockResolvedValue([
    sharingRow(LEGACY_PLAIN),
    sharingRow(LEGACY_DASHED),
  ]);
  mocks.transaction.mockImplementation(async (run: (tx: unknown) => unknown) =>
    run({ product: { findUnique: mocks.txFindUnique } }),
  );
});

describe("createPendingAction · Orion identity with legacy spellings", () => {
  it("captures against a product that already holds the same Orion identity instead of looping on ORION_CONFLICT", async () => {
    // The operator picked the copy the conflict message named, and the echoed
    // code came back with it. Before the fix the OTHER legacy copy was named
    // as holder, and picking that one named this one: a dead end.
    mocks.findProductById.mockResolvedValue(LEGACY_PLAIN);
    mocks.findProductByIdentity.mockResolvedValue(LEGACY_PLAIN);
    mocks.txFindUnique.mockResolvedValue(LEGACY_PLAIN);

    const result = await createPendingAction(
      PREV,
      baseFormData({ productId: "prod-plain", orionCode: "31972" }),
    );

    expect(result.orionConflict ?? null).toBeNull();
    expect(result.ok).toBe(true);
    // Already identified: nothing is written to the product.
    expect(mocks.applyOrionLink).not.toHaveBeenCalled();
    expect(mocks.registerPending).toHaveBeenCalledWith(
      expect.objectContaining({ productId: "prod-plain" }),
    );
  });

  it("rejects a manual capture whose code matches a legacy spelling, without minting a duplicate product", async () => {
    // `A31972` is canonical and `31972`/`A-31972` are not, so the unique
    // index never fires: without a semantic check a third copy is born.
    const result = await createPendingAction(
      PREV,
      baseFormData({
        manualName: "Sedatif tabletas",
        manualDuplicateConfirmed: "Sedatif tabletas",
        orionCode: "31972",
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.orionConflict).toEqual({
      holder: { productId: "prod-plain", productName: "SEDATIF PC X 40 TABLETAS" },
    });
    expect(result.error).toContain("SEDATIF PC X 40 TABLETAS");
    expect(mocks.registerPending).not.toHaveBeenCalled();
    expect(mocks.findOrCreateLaboratory).not.toHaveBeenCalled();
    // The typed order survives the rejection.
    expect(result.values?.manualName).toBe("Sedatif tabletas");
    expect(result.values?.orionCode).toBe("31972");
  });

  it("still reports ORION_CONFLICT for a codeless product when another product holds the code", async () => {
    // Genuine ambiguity: the selected product has no code and the number
    // already belongs elsewhere. Capture must never move or duplicate it.
    const codeless = { ...LEGACY_PLAIN, id: "prod-new", name: "Sedatif genérico", orionCode: null };
    mocks.findProductById.mockResolvedValue(codeless);
    mocks.findProductByIdentity.mockResolvedValue(codeless);

    const result = await createPendingAction(
      PREV,
      baseFormData({ productId: "prod-new", orionCode: "A31972" }),
    );

    expect(result.ok).toBe(false);
    expect(result.orionConflict).toEqual({
      holder: { productId: "prod-plain", productName: "SEDATIF PC X 40 TABLETAS" },
    });
    expect(mocks.applyOrionLink).not.toHaveBeenCalled();
    expect(mocks.registerPending).not.toHaveBeenCalled();
  });

  it("still registers a manual capture with a free code in canonical form", async () => {
    mocks.findProductsSharingOrionIdentity.mockResolvedValue([]);

    const result = await createPendingAction(
      PREV,
      baseFormData({
        manualName: "Sedatif tabletas",
        manualDuplicateConfirmed: "Sedatif tabletas",
        orionCode: "a-40001",
      }),
    );

    expect(result.ok).toBe(true);
    expect(mocks.registerPending).toHaveBeenCalledWith(
      expect.objectContaining({
        manual: expect.objectContaining({ name: "Sedatif tabletas", orionCode: "A40001" }),
      }),
    );
  });
});
