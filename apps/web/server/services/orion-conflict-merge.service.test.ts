import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Guardas de `repair-merges`. Prisma mockeado: cada test fija qué NO se
// escribe tanto como qué se informa.
// ---------------------------------------------------------------------------

const { prismaMock } = vi.hoisted(() => {
  const prismaMock = {
    user: { findUnique: vi.fn() },
    product: { findMany: vi.fn(), updateMany: vi.fn() },
    productBatch: { aggregate: vi.fn() },
    lot: { aggregate: vi.fn() },
    pending: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    missingItem: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { prismaMock };
});

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaMock }));

import {
  ORION_REPAIR_CONFIRM_ENV,
  ORION_REPAIR_CONFIRMATIONS,
  ORION_REPAIR_EXIT,
  OrionRepairGuardError,
} from "./orion-code-normalization.service";
import {
  formatOrionMergeReport,
  mergeExitCode,
  mergeOrionConflicts,
} from "./orion-conflict-merge.service";

const SUPERADMIN = { id: "sa-1", role: "SUPERADMIN", active: true, archivedAt: null };

type Row = {
  id: string;
  name: string;
  orionCode: string;
  createdAt: Date;
  active: boolean;
  needsReview: boolean;
  identityVersion: number;
  catalogVersion: number;
};

let minute = 0;
function product(id: string, orionCode: string, active = true): Row {
  minute += 1;
  return {
    id,
    name: `Producto ${id}`,
    orionCode,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
    active,
    needsReview: false,
    identityVersion: 1,
    catalogVersion: 1,
  };
}

let stock: Record<string, number> = {};
let rows: Row[] = [];
const writeAudit = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  minute = 0;
  stock = {};
  rows = [];
  prismaMock.user.findUnique.mockResolvedValue(SUPERADMIN);
  prismaMock.product.findMany.mockImplementation(async () => rows);
  prismaMock.productBatch.aggregate.mockImplementation(
    async ({ where }: { where: { productId: string } }) => ({
      _sum: { quantity: stock[where.productId] ?? 0 },
    }),
  );
  prismaMock.lot.aggregate.mockResolvedValue({ _sum: { onHand: 0 } });
  prismaMock.pending.findMany.mockResolvedValue([]);
  prismaMock.missingItem.findMany.mockResolvedValue([]);
  prismaMock.product.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.$queryRaw.mockImplementation(async () =>
    rows.map((row) => ({
      id: row.id,
      orionCode: row.orionCode,
      active: row.active,
      needsReview: row.needsReview,
      identityVersion: row.identityVersion,
      catalogVersion: row.catalogVersion,
    })),
  );
  prismaMock.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(prismaMock),
  );
});

const APPLY = {
  apply: true,
  actorId: "sa-1",
  confirmation: ORION_REPAIR_CONFIRMATIONS.merges,
};

describe("mergeOrionConflicts · responsable", () => {
  it.each([
    ["no existe", null],
    ["no es SUPERADMIN", { ...SUPERADMIN, role: "SUPERVISOR" }],
    ["está inactivo", { ...SUPERADMIN, active: false }],
    ["está archivado", { ...SUPERADMIN, archivedAt: new Date("2026-11-01") }],
  ])("rechaza en dry-run un actor que %s, antes de leer el catálogo", async (_l, user) => {
    prismaMock.user.findUnique.mockResolvedValue(user);

    await expect(mergeOrionConflicts({ actorId: "x" })).rejects.toBeInstanceOf(
      OrionRepairGuardError,
    );
    expect(prismaMock.product.findMany).not.toHaveBeenCalled();
  });
});

describe("mergeOrionConflicts · confirmación explícita", () => {
  it.each([
    ["sin confirmación", undefined],
    ["con la confirmación de repair-codes", ORION_REPAIR_CONFIRMATIONS.codes],
  ])("--apply %s no escribe nada", async (_l, confirmation) => {
    rows = [product("p1", "31972"), product("p2", "a-31972")];

    await expect(
      mergeOrionConflicts({ apply: true, actorId: "sa-1", confirmation }),
    ).rejects.toBeInstanceOf(OrionRepairGuardError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe("mergeOrionConflicts · preflight", () => {
  it("denuncia un inactivo FUERA del grupo que ya ocupa el canónico", async () => {
    rows = [product("p1", "31972"), product("p2", "a-31972"), product("old", "A31972", false)];

    const report = await mergeOrionConflicts({ actorId: "sa-1" });

    expect(report.blockers).toEqual([
      expect.objectContaining({
        kind: "CANONICAL_HELD_BY_INACTIVE",
        code: "A31972",
        holderId: "old",
      }),
    ]);
    expect(mergeExitCode(report)).toBe(ORION_REPAIR_EXIT.BLOCKED);
  });

  it("apply se niega entero ante un bloqueo de preflight, sin abrir transacciones", async () => {
    rows = [
      product("s1", "500"),
      product("s2", "a-500"),
      product("p1", "31972"),
      product("p2", "a-31972"),
      product("old", "A31972", false),
    ];

    const report = await mergeOrionConflicts(APPLY, { writeAudit });

    expect(report.refused).toBe(true);
    expect(report.applied).toBe(false);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
    expect(formatOrionMergeReport(report)).toContain("no se escribió nada");
  });

  it("un grupo con stock en varias copias se informa bloqueado pero no frena a los demás ni mueve su inventario", async () => {
    rows = [
      product("m1", "31972"),
      product("m2", "a-31972"),
      product("b1", "800"),
      product("b2", "a-800"),
    ];
    stock = { b1: 3, b2: 5 };

    const report = await mergeOrionConflicts(APPLY, { writeAudit });

    expect(report.blockers).toEqual([]);
    expect(report.applied).toBe(true);
    expect(report.blocked.map((group) => group.core)).toEqual(["800"]);
    expect(report.planned.map((group) => group.core)).toEqual(["31972"]);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const touched = prismaMock.product.updateMany.mock.calls.map(
      (call) => (call[0] as { where: { id: string } }).where.id,
    );
    expect(touched).not.toContain("b1");
    expect(touched).not.toContain("b2");
    expect(mergeExitCode(report)).toBe(ORION_REPAIR_EXIT.OK);
  });
});

describe("mergeOrionConflicts · códigos fuera de convención", () => {
  it("no fusiona códigos que solo difieren en mayúsculas: revisión manual", async () => {
    rows = [product("p1", "ori-1"), product("p2", "ORI-1")];

    const report = await mergeOrionConflicts({ actorId: "sa-1" });

    expect(report.planned).toEqual([]);
    expect(report.blocked).toEqual([]);
    expect(report.manualReview).toEqual([
      expect.objectContaining({ key: "ORI-1" }),
    ]);
    expect(formatOrionMergeReport(report)).toContain("revisión manual");
  });
});

describe("formatOrionMergeReport · regresión del dry-run", () => {
  it("conserva las líneas que el operador ya compara", async () => {
    rows = [
      product("m1", "31972"),
      product("m2", "a-31972"),
      product("b1", "800"),
      product("b2", "a-800"),
    ];
    stock = { b1: 3, b2: 5 };

    const text = formatOrionMergeReport(await mergeOrionConflicts({ actorId: "sa-1" }));
    const lines = text.split("\n");

    expect(lines[0]).toBe("Estado: plan");
    expect(lines).toContain("merges (1):");
    expect(lines).toContain("  - nº 31972 → A31972  survivor=m1");
    expect(lines).toContain("      copias: 31972[0] | a-31972[0]");
    expect(lines).toContain("      losers: m2");
    expect(lines).toContain("      pendings=0 missing=0");
    expect(lines).toContain("bloqueados (1):");
    expect(lines).toContain("  - nº 800: 800[3] | a-800[5]");
    expect(lines).toContain("Dry-run: no se escribió nada. Usá --apply para ejecutar.");
    expect(text).toContain(`${ORION_REPAIR_CONFIRM_ENV}=${ORION_REPAIR_CONFIRMATIONS.merges}`);
    expect(text).toContain("totales: merges=1 bloqueados=1 revisión-manual=0 bloqueos-preflight=0");
  });
});
