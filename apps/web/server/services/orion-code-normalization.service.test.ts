import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Guardas de `repair-codes`. Sin base: Prisma se mockea y cada test fija lo
// que la herramienta tiene prohibido hacer (escribir) tanto como lo que debe
// informar.
// ---------------------------------------------------------------------------

const { prismaMock } = vi.hoisted(() => {
  const prismaMock = {
    user: { findUnique: vi.fn() },
    product: { findMany: vi.fn(), updateMany: vi.fn() },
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
  exitCodeForOrionRepairError,
  formatNormalizationReport,
  normalizationExitCode,
  normalizeOrionCodes,
  parseOrionRepairCli,
} from "./orion-code-normalization.service";

const SUPERADMIN = {
  id: "sa-1",
  role: "SUPERADMIN",
  active: true,
  archivedAt: null,
};

type Row = { id: string; name: string; orionCode: string; active: boolean };

function product(id: string, orionCode: string, active = true): Row {
  return { id, name: `Producto ${id}`, orionCode, active };
}

const writeAudit = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue(SUPERADMIN);
  prismaMock.product.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(prismaMock),
  );
});

function onlyRowsOf(rows: Row[]) {
  // El servicio pide TODAS las filas con código —activas e inactivas— porque
  // un inactivo también ocupa el índice único de `orionCode`.
  prismaMock.product.findMany.mockResolvedValue(rows);
}

const APPLY = {
  apply: true,
  actorId: "sa-1",
  confirmation: ORION_REPAIR_CONFIRMATIONS.codes,
};

describe("normalizeOrionCodes · responsable", () => {
  it("rechaza en dry-run un actor que no existe, antes de leer el catálogo", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);

    await expect(normalizeOrionCodes({ actorId: "inventado" })).rejects.toBeInstanceOf(
      OrionRepairGuardError,
    );
    expect(prismaMock.product.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no es SUPERADMIN", { ...SUPERADMIN, role: "ADMIN" }],
    ["está inactivo", { ...SUPERADMIN, active: false }],
    ["está archivado", { ...SUPERADMIN, archivedAt: new Date("2026-11-01") }],
  ])("rechaza en dry-run un actor que %s", async (_label, user) => {
    prismaMock.user.findUnique.mockResolvedValue(user);

    await expect(normalizeOrionCodes({ actorId: "sa-1" })).rejects.toBeInstanceOf(
      OrionRepairGuardError,
    );
    expect(prismaMock.product.findMany).not.toHaveBeenCalled();
  });

  it("rechaza en apply el mismo actor inválido sin escribir", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    onlyRowsOf([product("p1", "123")]);

    await expect(normalizeOrionCodes(APPLY)).rejects.toBeInstanceOf(OrionRepairGuardError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe("normalizeOrionCodes · confirmación explícita", () => {
  it.each([
    ["sin confirmación", undefined],
    ["con la confirmación de otra herramienta", ORION_REPAIR_CONFIRMATIONS.merges],
    ["con un valor parecido", `${ORION_REPAIR_CONFIRMATIONS.codes} `],
  ])("--apply %s no escribe nada", async (_label, confirmation) => {
    onlyRowsOf([product("p1", "123")]);

    await expect(
      normalizeOrionCodes({ apply: true, actorId: "sa-1", confirmation }),
    ).rejects.toBeInstanceOf(OrionRepairGuardError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
  });
});

describe("normalizeOrionCodes · preflight", () => {
  it("el dry-run denuncia un inactivo que ya ocupa el código canónico", async () => {
    onlyRowsOf([product("p1", "123"), product("old", "A123", false)]);

    const report = await normalizeOrionCodes({ actorId: "sa-1" });

    expect(report.blockers).toEqual([
      expect.objectContaining({
        kind: "CANONICAL_HELD_BY_INACTIVE",
        productId: "p1",
        code: "A123",
        holderId: "old",
      }),
    ]);
    expect(normalizationExitCode(report)).toBe(ORION_REPAIR_EXIT.BLOCKED);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("apply se niega ENTERO si hay un bloqueo, aunque otros renombres sean seguros", async () => {
    onlyRowsOf([
      product("safe", "a-777"),
      product("p1", "123"),
      product("old", "A123", false),
    ]);

    const report = await normalizeOrionCodes(APPLY);

    expect(report.refused).toBe(true);
    expect(report.applied).toBe(false);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
    expect(writeAudit).not.toHaveBeenCalled();
    expect(formatNormalizationReport(report)).toContain("no se escribió nada");
  });

  it("un inactivo con OTRA grafía del número no bloquea: no ocupa el canónico", async () => {
    onlyRowsOf([product("p1", "123"), product("old", "a-123", false)]);

    const report = await normalizeOrionCodes({ actorId: "sa-1" });

    expect(report.blockers).toEqual([]);
    expect(report.renames.map((entry) => entry.productId)).toEqual(["p1"]);
    expect(normalizationExitCode(report)).toBe(ORION_REPAIR_EXIT.OK);
  });

  it("aplica los renombres cuando el preflight está limpio, firmados por el actor", async () => {
    onlyRowsOf([product("p1", "a-123"), product("p2", "A9")]);

    const report = await normalizeOrionCodes(APPLY, { writeAudit });

    expect(report.applied).toBe(true);
    expect(prismaMock.product.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", orionCode: "a-123" },
      data: { orionCode: "A123", identityVersion: { increment: 1 } },
    });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit.mock.calls[0]![1]).toMatchObject({
      entityId: "p1",
      context: { userId: "sa-1" },
    });
  });
});

describe("normalizeOrionCodes · códigos fuera de convención", () => {
  it("no agrupa por mayúsculas: los manda a revisión manual y no los toca", async () => {
    onlyRowsOf([product("p1", "ori-1"), product("p2", "ORI-1 "), product("p3", "123")]);

    const report = await normalizeOrionCodes({ actorId: "sa-1" });

    expect(report.conflicts).toEqual([]);
    expect(report.manualReview).toEqual([
      expect.objectContaining({
        key: "ORI-1",
        products: [
          expect.objectContaining({ productId: "p1", currentCode: "ori-1" }),
          expect.objectContaining({ productId: "p2", currentCode: "ORI-1 " }),
        ],
      }),
    ]);
    expect(report.renames.map((entry) => entry.productId)).toEqual(["p3"]);
    expect(formatNormalizationReport(report)).toContain("revisión manual");
  });
});

describe("formatNormalizationReport · regresión del dry-run", () => {
  it("conserva las líneas que el operador ya compara", async () => {
    onlyRowsOf([
      product("p1", "a-123"),
      product("p2", "A9"),
      product("c1", "31972"),
      product("c2", "a-31972"),
    ]);

    const text = formatNormalizationReport(await normalizeOrionCodes({ actorId: "sa-1" }));
    const lines = text.split("\n");

    expect(lines[0]).toBe("Estado: plan");
    expect(lines).toContain("ya canónicos: 1");
    expect(lines).toContain("renombres (1):");
    expect(lines).toContain("  - p1  a-123 -> A123");
    expect(lines).toContain("conflictos que NO se tocan (1):");
    expect(lines).toContain("  - nº 31972: 31972 | a-31972");
    expect(lines).toContain("Dry-run: no se escribió nada. Usá --apply para ejecutar.");
    expect(text).toContain(`${ORION_REPAIR_CONFIRM_ENV}=${ORION_REPAIR_CONFIRMATIONS.codes}`);
    expect(text).toContain("totales: renombres=1 conflictos=1 revisión-manual=0 bloqueos=0");
  });
});

describe("parseOrionRepairCli", () => {
  it("lee el actor, el modo y la confirmación del entorno", () => {
    expect(
      parseOrionRepairCli(["--actor=sa-1", "--apply"], {
        [ORION_REPAIR_CONFIRM_ENV]: "x",
      }),
    ).toEqual({ actorId: "sa-1", apply: true, confirmation: "x" });
    expect(parseOrionRepairCli(["--actor=sa-1"], {})).toEqual({
      actorId: "sa-1",
      apply: false,
      confirmation: undefined,
    });
  });

  it.each([
    ["sin actor", []],
    ["con actor vacío", ["--actor="]],
    ["con una bandera desconocida", ["--actor=sa-1", "--aply"]],
    ["con un argumento suelto", ["--actor=sa-1", "apply"]],
  ])("falla cerrado %s", (_label, argv) => {
    expect(() => parseOrionRepairCli(argv, {})).toThrow(OrionRepairGuardError);
  });
});

describe("códigos de salida", () => {
  it("separa guardas (2) de fallas inesperadas (1)", () => {
    expect(exitCodeForOrionRepairError(new OrionRepairGuardError("x"))).toBe(
      ORION_REPAIR_EXIT.USAGE,
    );
    expect(exitCodeForOrionRepairError(new Error("db"))).toBe(ORION_REPAIR_EXIT.FAILED);
    expect(ORION_REPAIR_EXIT).toEqual({ OK: 0, FAILED: 1, USAGE: 2, BLOCKED: 3 });
  });
});
