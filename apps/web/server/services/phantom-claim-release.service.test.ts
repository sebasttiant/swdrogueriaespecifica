import { describe, expect, it, vi } from "vitest";

// Solo se prueban las partes puras (argumentos, guardas y formato): la lógica
// de base vive en tests/postgres/phantom-claim-release.pg.test.ts.
vi.mock("@/lib/db/prisma", () => ({ prisma: {} }));

import {
  PHANTOM_CLAIM_RELEASE_CONFIRMATION,
  PhantomClaimReleaseGuardError,
  formatPhantomClaimReleaseReport,
  parsePhantomClaimReleaseCli,
  phantomClaimReleaseExitCode,
  type PhantomClaimReleaseReport,
} from "./phantom-claim-release.service";

const ID_A = "cmxngdlue003001o2bdv0f30i";
const ID_B = "cmu35zoz5014q01qivc71p840";
const HOST = { DEPLOY_TARGET: "vps-pruebas", HOST_HOSTNAME: "vps-pruebas" };

function guardError(fn: () => unknown): PhantomClaimReleaseGuardError {
  try {
    fn();
  } catch (error) {
    if (error instanceof PhantomClaimReleaseGuardError) return error;
    throw error;
  }
  throw new Error("se esperaba un error de guarda");
}

describe("parsePhantomClaimReleaseCli", () => {
  it("dry-run por defecto con actor, ids y host coincidente", () => {
    expect(parsePhantomClaimReleaseCli([`--actor=u1`, `--pendings=${ID_A},${ID_B}`], HOST)).toEqual({
      actorId: "u1",
      pendingIds: [ID_A, ID_B],
      apply: false,
    });
  });

  it("--apply exige la confirmación exacta", () => {
    const args = [`--actor=u1`, `--pendings=${ID_A}`, "--apply"];
    expect(guardError(() => parsePhantomClaimReleaseCli(args, HOST)).exitCode).toBe(2);
    expect(
      guardError(() => parsePhantomClaimReleaseCli(args, { ...HOST, CONFIRM_REPAIR_APPLY: "apply" })).exitCode,
    ).toBe(2);
    expect(
      parsePhantomClaimReleaseCli(args, { ...HOST, CONFIRM_REPAIR_APPLY: PHANTOM_CLAIM_RELEASE_CONFIRMATION }),
    ).toMatchObject({ apply: true });
  });

  it("DEPLOY_TARGET y HOST_HOSTNAME son obligatorios incluso en dry-run", () => {
    const args = [`--actor=u1`, `--pendings=${ID_A}`];
    expect(guardError(() => parsePhantomClaimReleaseCli(args, {})).exitCode).toBe(2);
    expect(guardError(() => parsePhantomClaimReleaseCli(args, { DEPLOY_TARGET: "x" })).exitCode).toBe(2);
  });

  it("un host distinto de DEPLOY_TARGET sale con 1", () => {
    const error = guardError(() =>
      parsePhantomClaimReleaseCli([`--actor=u1`, `--pendings=${ID_A}`], {
        DEPLOY_TARGET: "vps-produccion",
        HOST_HOSTNAME: "vps-pruebas",
      }),
    );
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("vps-pruebas");
  });

  it.each([
    ["sin actor", [`--pendings=${ID_A}`]],
    ["sin lista", ["--actor=u1"]],
    ["lista vacía", ["--actor=u1", "--pendings="]],
    ["id con formato inválido", ["--actor=u1", "--pendings=abc;drop"]],
    ["id repetido", ["--actor=u1", `--pendings=${ID_A},${ID_A}`]],
    ["argumento desconocido", ["--actor=u1", `--pendings=${ID_A}`, "--force"]],
  ])("rechaza uso inválido: %s", (_label, args) => {
    expect(guardError(() => parsePhantomClaimReleaseCli(args, HOST)).exitCode).toBe(2);
  });
});

describe("formatPhantomClaimReleaseReport", () => {
  const report: PhantomClaimReleaseReport = {
    mode: "dry-run",
    applied: false,
    items: [
      {
        pendingId: ID_A,
        outcome: "planned",
        refusals: [],
        pending: {
          productName: "AZITROMICINA",
          orionCode: "A8478",
          quantity: 2,
          status: "PENDIENTE",
          customerStatus: "POR_CONTACTAR",
          createdAt: new Date("2026-12-15T10:00:00.000Z"),
        },
        before: { availabilityStatus: "DISPONIBLE_COMPLETO", inventoryReadyQuantity: 2, reservedInventoryQuantity: 2 },
        after: { availabilityStatus: "ESPERANDO", inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 },
        reservations: [
          {
            id: "r1",
            batchId: ID_B,
            batchCode: "SIN LOTE",
            quantity: 2,
            batchQuantity: 2,
            createdAt: new Date("2026-12-15T10:00:00.013Z"),
          },
        ],
        rail: { action: "create", missingItemId: null, status: "FALTANTE", fromOutstanding: null, toOutstanding: 2 },
      },
      {
        pendingId: ID_B,
        outcome: "refused",
        refusals: [{ code: "TERMINAL", detail: "El pendiente está CANCELADO." }],
        pending: null,
        before: null,
        after: null,
        reservations: [],
        rail: null,
      },
    ],
  };

  it("imprime exactamente lo que cambiaría por id y los rechazos", () => {
    const text = formatPhantomClaimReleaseReport(report);
    expect(text).toContain("DRY-RUN");
    expect(text).toContain(ID_A);
    expect(text).toContain("AZITROMICINA (A8478)");
    expect(text).toContain("DISPONIBLE_COMPLETO → ESPERANDO");
    expect(text).toContain("inventoryReadyQuantity: 2 → 0");
    expect(text).toContain("reservedInventoryQuantity: 2 → 0");
    expect(text).toContain(`lote SIN LOTE (${ID_B}): 2 u`);
    expect(text).toContain("crear FALTANTE por 2 u");
    expect(text).toContain("TERMINAL");
    expect(text).toContain("El pendiente está CANCELADO.");
  });

  it("código de salida: 0 sin rechazos, 3 con alguno", () => {
    expect(phantomClaimReleaseExitCode(report)).toBe(3);
    expect(phantomClaimReleaseExitCode({ ...report, items: report.items.slice(0, 1) })).toBe(0);
  });
});
