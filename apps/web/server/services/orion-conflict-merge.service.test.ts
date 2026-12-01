import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Guardas de `repair-merges`. Prisma mockeado: cada test fija qué NO se
// escribe tanto como qué se informa.
// ---------------------------------------------------------------------------

const { prismaMock } = vi.hoisted(() => {
  const prismaMock = {
    user: { findUnique: vi.fn() },
    product: { findMany: vi.fn(), updateMany: vi.fn() },
    productBatch: { aggregate: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    inventoryEntry: { updateMany: vi.fn() },
    lot: { aggregate: vi.fn() },
    pendingInventoryReservation: { count: vi.fn() },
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

type BatchRow = {
  id: string;
  productId: string;
  batchCode: string;
  quantity: number;
};

let stock: Record<string, number> = {};
let rows: Row[] = [];
let batches: BatchRow[] = [];
const writeAudit = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  minute = 0;
  stock = {};
  rows = [];
  batches = [];
  prismaMock.user.findUnique.mockResolvedValue(SUPERADMIN);
  prismaMock.product.findMany.mockImplementation(async () => rows);
  prismaMock.productBatch.aggregate.mockImplementation(
    async ({ where }: { where: { productId: string } }) => ({
      _sum: { quantity: stock[where.productId] ?? 0 },
    }),
  );
  prismaMock.productBatch.findMany.mockImplementation(
    async ({ where }: { where: { productId: { in: string[] } } }) =>
      batches.filter((batch) => where.productId.in.includes(batch.productId)),
  );
  prismaMock.productBatch.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.inventoryEntry.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.lot.aggregate.mockResolvedValue({ _sum: { onHand: 0 } });
  prismaMock.pendingInventoryReservation.count.mockResolvedValue(0);
  prismaMock.pending.findMany.mockResolvedValue([]);
  prismaMock.missingItem.findMany.mockResolvedValue([]);
  prismaMock.product.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.$queryRaw.mockImplementation(async (...args: unknown[]) => {
    const query = args[0] as readonly string[] | { strings?: readonly string[] };
    const sql = Array.isArray(query)
      ? (query as readonly string[]).join("?")
      : ((query as { strings?: readonly string[] }).strings ?? []).join("?");
    if (!sql.includes("FROM products")) return [];
    return rows.map((row) => ({
      id: row.id,
      orionCode: row.orionCode,
      active: row.active,
      needsReview: row.needsReview,
      identityVersion: row.identityVersion,
      catalogVersion: row.catalogVersion,
    }));
  });
  prismaMock.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(prismaMock),
  );
});

const APPLY = {
  apply: true,
  actorId: "sa-1",
  confirmation: ORION_REPAIR_CONFIRMATIONS.merges,
};

const CONSOLIDATE_APPLY = {
  apply: true,
  actorId: "sa-1",
  consolidateStock: true,
  confirmation: ORION_REPAIR_CONFIRMATIONS.stockMerges,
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

describe("mergeOrionConflicts · consolidación de stock", () => {
  it("mantiene bloqueado el grupo con varias copias con stock si no se autoriza la consolidación", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };

    const report = await mergeOrionConflicts({ actorId: "sa-1" });

    expect(report.planned).toEqual([]);
    expect(report.blocked).toHaveLength(1);
  });

  it("planifica mover cada lote conservando id y cantidad; renombra solo el SIN LOTE que colisiona", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 7 };
    batches = [
      { id: "b-survivor", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b-collision", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
      { id: "b-distinct", productId: "p2", batchCode: "L-22", quantity: 2 },
    ];

    const report = await mergeOrionConflicts({
      actorId: "sa-1",
      consolidateStock: true,
    });

    expect(report.blocked).toEqual([]);
    expect(report.planned).toEqual([
      expect.objectContaining({
        core: "800",
        survivorId: "p1",
        loserIds: ["p2"],
        batchMoves: [
          {
            batchId: "b-collision",
            fromProductId: "p2",
            toProductId: "p1",
            fromBatchCode: "SIN LOTE",
            toBatchCode: "SIN LOTE [ORION-MERGE:b-collision]",
            quantity: 5,
          },
          {
            batchId: "b-distinct",
            fromProductId: "p2",
            toProductId: "p1",
            fromBatchCode: "L-22",
            toBatchCode: "L-22",
            quantity: 2,
          },
        ],
      }),
    ]);
    expect(formatOrionMergeReport(report)).toContain("lotes=2 renombrados=1 unidades=7");
  });

  it("--apply con consolidación rechaza la confirmación vieja antes de escribir", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };

    await expect(
      mergeOrionConflicts({
        apply: true,
        actorId: "sa-1",
        consolidateStock: true,
        confirmation: ORION_REPAIR_CONFIRMATIONS.merges,
      }),
    ).rejects.toBeInstanceOf(OrionRepairGuardError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("apply reasigna lotes e entradas sin cambiar cantidades y audita cada lote", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(report.applied).toBe(true);
    expect(prismaMock.productBatch.updateMany).toHaveBeenCalledWith({
      where: {
        id: "b2",
        productId: "p2",
        batchCode: "SIN LOTE",
        quantity: 5,
      },
      data: {
        productId: "p1",
        batchCode: "SIN LOTE [ORION-MERGE:b2]",
      },
    });
    expect(prismaMock.inventoryEntry.updateMany).toHaveBeenCalledWith({
      where: { productBatchId: "b2", productId: "p2" },
      data: { productId: "p1" },
    });
    expect(writeAudit).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        entity: "ProductBatch",
        entityId: "b2",
        before: expect.objectContaining({ productId: "p2", quantity: 5 }),
        after: expect.objectContaining({ productId: "p1", quantity: 5 }),
      }),
    );
  });

  it("aborta si una entrada concurrente cambia el lote después del plan", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];
    prismaMock.productBatch.updateMany.mockResolvedValueOnce({ count: 0 });

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(report.planned).toEqual([]);
    expect(report.applicationFailures).toEqual([
      expect.objectContaining({ core: "800", reason: "El lote b2 cambió durante el merge." }),
    ]);
    expect(mergeExitCode(report)).toBe(ORION_REPAIR_EXIT.BLOCKED);
    const text = formatOrionMergeReport(report);
    expect(text).toContain("Estado: aplicación incompleta");
    expect(text).toContain("fallos durante apply (1):");
    expect(text).not.toContain("Dry-run");
    expect(prismaMock.inventoryEntry.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("con una sola copia con stock la conserva como sobreviviente y no mueve lotes", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p2: 4 };
    batches = [{ id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 4 }];

    const report = await mergeOrionConflicts({ actorId: "sa-1", consolidateStock: true });

    expect(report.blocked).toEqual([]);
    expect(report.planned).toEqual([
      expect.objectContaining({ survivorId: "p2", loserIds: ["p1"], batchMoves: [] }),
    ]);
  });

  it("bloquea el grupo si un pendiente no abierto conserva reservas sobre lotes perdedores", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];
    prismaMock.pending.findMany.mockResolvedValue([{ id: "open-1" }]);
    prismaMock.pendingInventoryReservation.count.mockResolvedValue(2);

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(prismaMock.pendingInventoryReservation.count).toHaveBeenCalledWith({
      where: {
        batch: { productId: { in: ["p2"] } },
        pendingId: { notIn: ["open-1"] },
      },
    });
    expect(report.planned).toEqual([]);
    expect(report.blocked).toEqual([
      expect.objectContaining({ core: "800", reason: expect.stringContaining("2 reserva(s)") }),
    ]);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.productBatch.updateMany).not.toHaveBeenCalled();
  });

  it("aborta el grupo si aparece una reserva ajena al plan sobre un lote a mover", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];
    prismaMock.pendingInventoryReservation.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(prismaMock.pendingInventoryReservation.count).toHaveBeenLastCalledWith({
      where: { batchId: { in: ["b2"] }, pendingId: { notIn: [] } },
    });
    expect(report.applicationFailures).toEqual([
      expect.objectContaining({ core: "800", reason: expect.stringContaining("reserva") }),
    ]);
    expect(mergeExitCode(report)).toBe(ORION_REPAIR_EXIT.BLOCKED);
    expect(prismaMock.productBatch.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("aborta el grupo si un perdedor gana un lote nuevo (aunque sea de cantidad 0) entre plan y apply", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];
    prismaMock.$transaction.mockImplementationOnce((fn: (tx: unknown) => unknown) => {
      batches.push({ id: "b3", productId: "p2", batchCode: "L-9", quantity: 0 });
      return fn(prismaMock);
    });

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(report.applicationFailures).toEqual([
      expect.objectContaining({ core: "800", reason: expect.stringContaining("lotes") }),
    ]);
    expect(prismaMock.productBatch.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("aborta el grupo si el sobreviviente ya tiene el código destino al aplicar", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "L-22", quantity: 5 },
    ];
    prismaMock.$transaction.mockImplementationOnce((fn: (tx: unknown) => unknown) => {
      batches.push({ id: "b0", productId: "p1", batchCode: "L-22", quantity: 1 });
      return fn(prismaMock);
    });

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(report.applicationFailures).toEqual([
      expect.objectContaining({ core: "800", reason: expect.stringContaining("L-22") }),
    ]);
    expect(prismaMock.productBatch.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("traduce un P2002 al mover el lote en fallo de apply del grupo, no en excepción", async () => {
    rows = [product("p1", "A800"), product("p2", "a-800")];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 3 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];
    prismaMock.productBatch.updateMany.mockRejectedValueOnce(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    const report = await mergeOrionConflicts(CONSOLIDATE_APPLY, { writeAudit });

    expect(report.applicationFailures).toEqual([
      expect.objectContaining({ core: "800", reason: expect.stringContaining("b2") }),
    ]);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it("un código destino imposible al planificar bloquea solo ese grupo", async () => {
    rows = [
      product("m1", "31972"),
      product("m2", "a-31972"),
      product("p1", "A800"),
      product("p2", "a-800"),
    ];
    stock = { p1: 3, p2: 5 };
    batches = [
      { id: "b1", productId: "p1", batchCode: "SIN LOTE", quantity: 2 },
      { id: "b1x", productId: "p1", batchCode: "SIN LOTE [ORION-MERGE:b2]", quantity: 1 },
      { id: "b2", productId: "p2", batchCode: "SIN LOTE", quantity: 5 },
    ];

    const report = await mergeOrionConflicts({ actorId: "sa-1", consolidateStock: true });

    expect(report.planned.map((group) => group.core)).toEqual(["31972"]);
    expect(report.blocked).toEqual([
      expect.objectContaining({
        core: "800",
        reason: expect.stringContaining("SIN LOTE [ORION-MERGE:b2]"),
      }),
    ]);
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
