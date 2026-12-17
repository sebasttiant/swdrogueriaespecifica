import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AUDIT_ACTIONS } from "@/lib/constants/audit";
import { prisma } from "@/lib/db/prisma";
import { clientOrderMissingWhere } from "@/server/repositories/missing-item.repository";
import {
  PHANTOM_CLAIM_RELEASE_CHANNEL,
  PHANTOM_CLAIM_RELEASE_CONFIRMATION,
  PhantomClaimReleaseGuardError,
  phantomClaimReleaseExitCode,
  releasePhantomClaims,
} from "@/server/services/phantom-claim-release.service";

// --------------------------------------------------------------------------
// S9 — liberación de reservas fantasma.
//
// Antes de la confirmación explícita de bodega (S1/S2), el alta de un pendiente
// reservaba stock histórico de `product_batches` a los milisegundos de nacer:
// el pendiente quedaba "Listo para facturar" sin que bodega hubiera entregado
// nada. Estos tests siembran ese estado viejo con escrituras directas (el código
// que lo producía ya no existe) y prueban que la herramienta:
//   - en dry-run no cambia NADA (foto completa idéntica);
//   - al aplicar suelta la reserva, deja el pendiente ESPERANDO y garantiza el
//     riel abierto, sin tocar cantidades de lote ni encolar avisos;
//   - se niega sin escribir ante cualquier evidencia de llegada real;
//   - es idempotente.
// --------------------------------------------------------------------------

const APP_DIRECTORY = fileURLToPath(new URL("../..", import.meta.url));
const run = randomUUID().slice(0, 8);
let actorId = "";
let ownerId = "";
const productIds: string[] = [];

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const plusMs = (at: Date, ms: number) => new Date(at.getTime() + ms);

async function product(name: string) {
  const row = await prisma.product.create({
    data: {
      code: `PCR-${run}-${productIds.length}`,
      orionCode: `PCR${run}${productIds.length}`,
      name,
      unit: "unidad",
    },
  });
  productIds.push(row.id);
  return row.id;
}

/** Lote histórico: existía antes del pendiente y no tiene entrada posterior. */
async function legacyBatch(productId: string, quantity: number, createdAt = minutesAgo(600)) {
  return prisma.productBatch.create({
    data: {
      productId,
      batchCode: `SIN LOTE ${randomUUID().slice(0, 6)}`,
      quantity,
      status: "DISPONIBLE",
      createdAt,
    },
  });
}

/**
 * El estado que dejaba el alta vieja: `reserved` unidades reservadas del lote
 * a los 13 ms de nacer, el pendiente disponible y, si la reserva no cubría
 * todo, un riel FALTANTE solo por el déficit.
 */
async function phantomPending(
  productId: string,
  batchId: string,
  quantity: number,
  reserved: number,
  createdAt = minutesAgo(60),
) {
  const pending = await prisma.pending.create({
    data: {
      productId,
      quantity,
      promisedAt: new Date(Date.now() + 86_400_000),
      createdById: ownerId,
      createdAt,
      inventoryReadyQuantity: reserved,
      reservedInventoryQuantity: reserved,
      availabilityStatus: reserved >= quantity ? "DISPONIBLE_COMPLETO" : "DISPONIBLE_PARCIAL",
    },
  });
  await prisma.pendingInventoryReservation.create({
    data: { pendingId: pending.id, batchId, quantity: reserved, createdAt: plusMs(createdAt, 13) },
  });
  if (reserved < quantity) {
    await prisma.missingItem.create({
      data: {
        productId,
        quantity: quantity - reserved,
        originId: pending.id,
        createdById: ownerId,
        createdAt: plusMs(createdAt, 13),
      },
    });
  }
  return pending;
}

async function snapshot() {
  const scope = { productId: { in: productIds } };
  const [products, batches, reservations, pendings, missing, entries, allocations, deliveries, audits, outbox] =
    await Promise.all([
      prisma.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } }),
      prisma.productBatch.findMany({ where: scope, orderBy: { id: "asc" } }),
      prisma.pendingInventoryReservation.findMany({
        where: { batch: scope },
        orderBy: { id: "asc" },
      }),
      prisma.pending.findMany({ where: scope, orderBy: { id: "asc" } }),
      prisma.missingItem.findMany({ where: scope, orderBy: { id: "asc" } }),
      prisma.inventoryEntry.findMany({ where: scope, orderBy: { id: "asc" } }),
      prisma.inventoryAllocation.findMany({
        where: { missingItem: scope },
        orderBy: { id: "asc" },
      }),
      prisma.pendingDelivery.findMany({ where: { pending: scope }, orderBy: { id: "asc" } }),
      prisma.auditLog.findMany({ orderBy: { id: "asc" } }),
      prisma.notificationOutbox.findMany({ orderBy: { id: "asc" } }),
    ]);
  return { products, batches, reservations, pendings, missing, entries, allocations, deliveries, audits, outbox };
}

async function batchTotals() {
  const batches = await prisma.productBatch.findMany({ where: { productId: { in: productIds } } });
  const reserved = await prisma.pendingInventoryReservation.aggregate({
    where: { batch: { productId: { in: productIds } } },
    _sum: { quantity: true },
  });
  const physical = batches.reduce((total, row) => total + row.quantity, 0);
  return { physical, reserved: reserved._sum.quantity ?? 0, free: physical - (reserved._sum.quantity ?? 0) };
}

beforeEach(async () => {
  actorId = (
    await prisma.user.create({
      data: { email: `pcr-admin-${randomUUID()}@test.local`, name: "Admin", role: "ADMIN" },
    })
  ).id;
  ownerId = (
    await prisma.user.create({
      data: { email: `pcr-seller-${randomUUID()}@test.local`, name: "Vendedora", role: "OPERADOR" },
    })
  ).id;
});

afterEach(async () => {
  const scope = { productId: { in: productIds } };
  const pendingIds = (await prisma.pending.findMany({ where: scope, select: { id: true } })).map((p) => p.id);
  await prisma.notificationOutbox.deleteMany({ where: { aggregateId: { in: pendingIds } } });
  await prisma.pendingInventoryReservation.deleteMany({ where: { batch: scope } });
  await prisma.inventoryAllocation.deleteMany({ where: { missingItem: scope } });
  await prisma.pendingDelivery.deleteMany({ where: { pending: scope } });
  await prisma.missingItem.deleteMany({ where: scope });
  await prisma.inventoryEntry.deleteMany({ where: scope });
  await prisma.auditLog.deleteMany({ where: { userId: { in: [actorId, ownerId] } } });
  await prisma.productBatch.deleteMany({ where: scope });
  await prisma.pending.deleteMany({ where: scope });
  await prisma.product.deleteMany({ where: { id: { in: productIds } } });
  await prisma.user.deleteMany({ where: { id: { in: [actorId, ownerId] } } });
  productIds.length = 0;
});

describe("releasePhantomClaims · dry-run", () => {
  it("describe por id qué cambiaría y no escribe nada (foto completa idéntica)", async () => {
    const productId = await product("AZITROMICINA");
    const batch = await legacyBatch(productId, 5);
    const full = await phantomPending(productId, batch.id, 2, 2);
    const partialProduct = await product("MEGA CRANBERRY");
    const partialBatch = await legacyBatch(partialProduct, 1);
    const partial = await phantomPending(partialProduct, partialBatch.id, 3, 1);
    const before = await snapshot();

    const report = await releasePhantomClaims({ actorId, pendingIds: [full.id, partial.id], apply: false });

    expect(report.mode).toBe("dry-run");
    expect(report.applied).toBe(false);
    expect(phantomClaimReleaseExitCode(report)).toBe(0);
    const [fullItem, partialItem] = report.items;
    expect(fullItem).toMatchObject({
      pendingId: full.id,
      outcome: "planned",
      refusals: [],
      before: { availabilityStatus: "DISPONIBLE_COMPLETO", inventoryReadyQuantity: 2, reservedInventoryQuantity: 2 },
      after: { availabilityStatus: "ESPERANDO", inventoryReadyQuantity: 0, reservedInventoryQuantity: 0 },
      rail: { action: "create", missingItemId: null, toOutstanding: 2 },
    });
    expect(fullItem?.reservations).toEqual([
      expect.objectContaining({ batchId: batch.id, batchCode: batch.batchCode, quantity: 2 }),
    ]);
    expect(partialItem).toMatchObject({
      pendingId: partial.id,
      outcome: "planned",
      rail: { action: "adjust", fromOutstanding: 2, toOutstanding: 3 },
    });
    expect(await snapshot()).toEqual(before);
  });
});

describe("releasePhantomClaims · apply", () => {
  it("suelta la reserva, deja el pendiente ESPERANDO y lo devuelve a Abastecimiento", async () => {
    const productId = await product("MINOXITEN");
    const batch = await legacyBatch(productId, 4);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    const outboxBefore = await prisma.notificationOutbox.count();

    const report = await releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: true });

    expect(report.applied).toBe(true);
    expect(report.items[0]).toMatchObject({ pendingId: pending.id, outcome: "released" });
    expect(phantomClaimReleaseExitCode(report)).toBe(0);
    expect(await prisma.pendingInventoryReservation.count({ where: { pendingId: pending.id } })).toBe(0);
    const after = await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } });
    expect(after).toMatchObject({
      availabilityStatus: "ESPERANDO",
      inventoryReadyQuantity: 0,
      reservedInventoryQuantity: 0,
      status: pending.status,
      customerStatus: pending.customerStatus,
      purchaseStatus: pending.purchaseStatus,
      quantity: 2,
    });
    // El lote físico no se toca: la reserva nunca lo había decrementado.
    expect((await prisma.productBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(4);

    const rails = await prisma.missingItem.findMany({ where: { originId: pending.id } });
    expect(rails).toHaveLength(1);
    expect(rails[0]).toMatchObject({
      productId,
      quantity: 2,
      receivedQuantity: 0,
      status: "FALTANTE",
      createdById: ownerId,
      confirmedAt: null,
    });
    // Reaparece en la cola de Abastecimiento.
    expect(
      await prisma.missingItem.count({
        where: { AND: [clientOrderMissingWhere({ includeArrived: true }), { id: rails[0]!.id }] },
      }),
    ).toBe(1);

    const audits = await prisma.auditLog.findMany({
      where: { entityId: pending.id, channel: PHANTOM_CLAIM_RELEASE_CHANNEL },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: AUDIT_ACTIONS.PENDING_UPDATE, userId: actorId, entity: "Pending" });
    expect(audits[0]?.before).toMatchObject({
      availabilityStatus: "DISPONIBLE_COMPLETO",
      inventoryReadyQuantity: 2,
      reservedInventoryQuantity: 2,
    });
    expect(audits[0]?.after).toMatchObject({
      availabilityStatus: "ESPERANDO",
      inventoryReadyQuantity: 0,
      reservedInventoryQuantity: 0,
      releasedUnits: 2,
    });
    // Ningún aviso de disponibilidad (ni de ningún tipo).
    expect(await prisma.notificationOutbox.count()).toBe(outboxBefore);
  });

  it("amplía el riel abierto existente al total adeudado en vez de duplicarlo", async () => {
    const productId = await product("HIERRO SACAROSA");
    const batch = await legacyBatch(productId, 1);
    const pending = await phantomPending(productId, batch.id, 3, 1);
    const existing = await prisma.missingItem.findFirstOrThrow({ where: { originId: pending.id } });

    await releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: true });

    const rails = await prisma.missingItem.findMany({ where: { originId: pending.id } });
    expect(rails).toHaveLength(1);
    expect(rails[0]).toMatchObject({ id: existing.id, quantity: 3, status: "FALTANTE" });
  });

  it("conserva el inventario: lotes idénticos y las unidades sueltas quedan libres", async () => {
    const productId = await product("PILOGAN");
    const batch = await legacyBatch(productId, 6);
    const a = await phantomPending(productId, batch.id, 2, 2, minutesAgo(90));
    const b = await phantomPending(productId, batch.id, 1, 1, minutesAgo(80));
    const batchesBefore = await prisma.productBatch.findMany({ where: { productId }, orderBy: { id: "asc" } });
    const totalsBefore = await batchTotals();

    await releasePhantomClaims({ actorId, pendingIds: [a.id, b.id], apply: true });

    expect(await prisma.productBatch.findMany({ where: { productId }, orderBy: { id: "asc" } })).toEqual(
      batchesBefore,
    );
    const totalsAfter = await batchTotals();
    expect(totalsAfter.physical).toBe(totalsBefore.physical);
    expect(totalsAfter.reserved).toBe(totalsBefore.reserved - 3);
    expect(totalsAfter.free).toBe(totalsBefore.free + 3);
  });

  it("es idempotente: repetir sobre un pendiente ya liberado es noop y no escribe", async () => {
    const productId = await product("GLAUCOMED");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    await releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: true });
    const before = await snapshot();

    const dry = await releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: false });
    const again = await releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: true });

    expect(dry.items[0]?.outcome).toBe("noop");
    expect(again.items[0]?.outcome).toBe("noop");
    expect(phantomClaimReleaseExitCode(again)).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it("libera una reserva sobre un lote con entrada ANTERIOR al pendiente (procedencia vieja)", async () => {
    const productId = await product("SLINDA");
    const batch = await legacyBatch(productId, 3, minutesAgo(600));
    await prisma.inventoryEntry.create({
      data: { productId, quantity: 3, requestFingerprint: "old", productBatchId: batch.id, createdAt: minutesAgo(600) },
    });
    const pending = await phantomPending(productId, batch.id, 1, 1);

    const report = await releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: true });

    expect(report.items[0]?.outcome).toBe("released");
  });
});

describe("releasePhantomClaims · se niega sin escribir", () => {
  async function expectRefusedUnchanged(pendingId: string, code: string) {
    const before = await snapshot();
    for (const apply of [false, true]) {
      const report = await releasePhantomClaims({ actorId, pendingIds: [pendingId], apply });
      expect(report.applied).toBe(false);
      expect(report.items[0]?.outcome).toBe("refused");
      expect(report.items[0]?.refusals.map((r) => r.code)).toContain(code);
      expect(phantomClaimReleaseExitCode(report)).toBe(3);
    }
    expect(await snapshot()).toEqual(before);
  }

  it.each(["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"] as const)("pendiente terminal %s", async (status) => {
    const productId = await product(`TERMINAL ${status}`);
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    await prisma.pending.update({ where: { id: pending.id }, data: { status } });

    await expectRefusedUnchanged(pending.id, "TERMINAL");
  });

  it("pendiente con entregas", async () => {
    const productId = await product("ENTREGADO PARCIAL");
    const batch = await legacyBatch(productId, 3);
    const pending = await phantomPending(productId, batch.id, 3, 2);
    await prisma.pendingDelivery.create({ data: { pendingId: pending.id, quantity: 1, deliveredById: ownerId } });
    // La base exige facturar antes de entregar (deliveredQuantity <= invoicedQuantity).
    await prisma.pending.update({
      where: { id: pending.id },
      data: { invoicedQuantity: 1, deliveredQuantity: 1, status: "PARCIAL" },
    });

    await expectRefusedUnchanged(pending.id, "DELIVERED");
  });

  it("pendiente ya facturado contra la reserva", async () => {
    const productId = await product("FACTURADO");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    await prisma.pending.update({
      where: { id: pending.id },
      data: { invoicedQuantity: 2, invoicedAt: new Date(), customerStatus: "FACTURADO" },
    });

    await expectRefusedUnchanged(pending.id, "INVOICED");
  });

  it("reserva respaldada por una entrada creada DESPUÉS del pendiente (llegada real)", async () => {
    const productId = await product("ACIDO RETINOICO");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    await prisma.inventoryEntry.create({
      data: { productId, quantity: 2, requestFingerprint: "real", productBatchId: batch.id, createdAt: plusMs(pending.createdAt, 60_000) },
    });

    await expectRefusedUnchanged(pending.id, "ENTRY_BACKED_RESERVATION");
  });

  it("una entrada creada en el MISMO instante que el pendiente también cuenta como llegada", async () => {
    const productId = await product("MINO FOAM");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 1, 1);
    await prisma.inventoryEntry.create({
      data: { productId, quantity: 1, requestFingerprint: "same", productBatchId: batch.id, createdAt: pending.createdAt },
    });

    await expectRefusedUnchanged(pending.id, "ENTRY_BACKED_RESERVATION");
  });

  it("pendiente con asignación de una entrada (riel ya recibido)", async () => {
    const productId = await product("ASIGNADO");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    const entry = await prisma.inventoryEntry.create({
      data: { productId, quantity: 1, requestFingerprint: "alloc", createdAt: minutesAgo(10) },
    });
    const rail = await prisma.missingItem.create({
      data: { productId, quantity: 1, receivedQuantity: 1, originId: pending.id, status: "RECIBIDO" },
    });
    await prisma.inventoryAllocation.create({
      data: { inventoryEntryId: entry.id, missingItemId: rail.id, pendingId: pending.id, quantity: 1 },
    });

    await expectRefusedUnchanged(pending.id, "ENTRY_ALLOCATION");
  });

  it("bodega ya marcó la llegada física (LLEGO_BODEGA)", async () => {
    const productId = await product("LLEGADA");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 1);
    await prisma.pending.update({ where: { id: pending.id }, data: { availabilityStatus: "LLEGO_BODEGA" } });

    await expectRefusedUnchanged(pending.id, "ARRIVED_AT_WAREHOUSE");
  });

  it("faltante EN_BODEGA aunque la disponibilidad no haya pasado a LLEGO_BODEGA (llegada parcial)", async () => {
    const productId = await product("LLEGADA PARCIAL");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 3, 1);
    await prisma.missingItem.updateMany({ where: { originId: pending.id }, data: { status: "EN_BODEGA" } });
    expect((await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } })).availabilityStatus).toBe(
      "DISPONIBLE_PARCIAL",
    );

    await expectRefusedUnchanged(pending.id, "ARRIVED_AT_WAREHOUSE");
  });

  it("apply con un faltante EN_BODEGA en la lista no escribe NINGUNO", async () => {
    const productId = await product("EN BODEGA MIXTO");
    const batch = await legacyBatch(productId, 4);
    const ok = await phantomPending(productId, batch.id, 2, 2, minutesAgo(70));
    const arrived = await phantomPending(productId, batch.id, 3, 1, minutesAgo(65));
    await prisma.missingItem.updateMany({ where: { originId: arrived.id }, data: { status: "EN_BODEGA" } });
    const before = await snapshot();

    const report = await releasePhantomClaims({ actorId, pendingIds: [ok.id, arrived.id], apply: true });

    expect(report.applied).toBe(false);
    expect(report.items.map((item) => item.outcome)).toEqual(["planned", "refused"]);
    expect(report.items[1]?.refusals.map((r) => r.code)).toEqual(["ARRIVED_AT_WAREHOUSE"]);
    expect(phantomClaimReleaseExitCode(report)).toBe(3);
    expect(await snapshot()).toEqual(before);
  });

  it("entrada posterior del mismo producto sin lote vinculado (no se puede descartar)", async () => {
    const productId = await product("SIN VINCULO");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 1, 1);
    await prisma.inventoryEntry.create({
      data: { productId, quantity: 1, requestFingerprint: "legacy", createdAt: plusMs(pending.createdAt, 1_000) },
    });

    await expectRefusedUnchanged(pending.id, "UNLINKED_LATER_ENTRY");
  });

  it("más de un faltante abierto: riel ambiguo, se revisa a mano", async () => {
    const productId = await product("DOS RIELES");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 3, 1);
    await prisma.missingItem.create({ data: { productId, quantity: 1, originId: pending.id, status: "PEDIDO" } });

    await expectRefusedUnchanged(pending.id, "AMBIGUOUS_RAIL");
  });

  it("id inexistente", async () => {
    await product("PLACEHOLDER");
    await expectRefusedUnchanged("cnotexistingpending0000000", "NOT_FOUND");
  });

  it("apply con un id rechazado no escribe NINGUNO de la lista", async () => {
    const productId = await product("MIXTO");
    const batch = await legacyBatch(productId, 4);
    const ok = await phantomPending(productId, batch.id, 2, 2, minutesAgo(70));
    const terminal = await phantomPending(productId, batch.id, 1, 1, minutesAgo(65));
    await prisma.pending.update({ where: { id: terminal.id }, data: { status: "CANCELADO" } });
    const before = await snapshot();

    const report = await releasePhantomClaims({ actorId, pendingIds: [ok.id, terminal.id], apply: true });

    expect(report.applied).toBe(false);
    expect(report.items.map((item) => item.outcome)).toEqual(["planned", "refused"]);
    expect(phantomClaimReleaseExitCode(report)).toBe(3);
    expect(await snapshot()).toEqual(before);
  });

  it("actor que no es administrador activo: error de guarda antes de leer pendientes", async () => {
    const productId = await product("ACTOR");
    const batch = await legacyBatch(productId, 1);
    const pending = await phantomPending(productId, batch.id, 1, 1);
    await prisma.user.update({ where: { id: actorId }, data: { role: "OPERADOR" } });
    const before = await snapshot();

    await expect(
      releasePhantomClaims({ actorId, pendingIds: [pending.id], apply: true }),
    ).rejects.toBeInstanceOf(PhantomClaimReleaseGuardError);
    expect(await snapshot()).toEqual(before);
  });
});

// --------------------------------------------------------------------------
// El diagnóstico de solo lectura del runbook se ejecuta tal cual está escrito:
// un SQL documentado que no corre es peor que no documentarlo.
// --------------------------------------------------------------------------
describe("runbook · diagnóstico de solo lectura", () => {
  function runbookDiagnosticSql(): string {
    const runbook = readFileSync(
      fileURLToPath(new URL("../../../../docs/runbook-liberar-reservas-fantasma.md", import.meta.url)),
      "utf8",
    );
    const start = runbook.indexOf("-- >>> diagnostico-reservas-fantasma");
    const end = runbook.indexOf("-- <<< diagnostico-reservas-fantasma");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return runbook.slice(start, end);
  }

  it("lista la reserva fantasma y omite la llegada real y el terminal", async () => {
    const productId = await product("DIAGNOSTICO");
    const batch = await legacyBatch(productId, 6);
    const phantom = await phantomPending(productId, batch.id, 2, 2, minutesAgo(90));
    const arrived = await phantomPending(productId, batch.id, 1, 1, minutesAgo(80));
    await prisma.inventoryEntry.create({
      data: { productId, quantity: 1, requestFingerprint: "real", productBatchId: batch.id, createdAt: minutesAgo(70) },
    });
    const terminal = await phantomPending(productId, batch.id, 1, 1, minutesAgo(60));
    await prisma.pending.update({ where: { id: terminal.id }, data: { status: "CANCELADO" } });

    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      return tx.$queryRawUnsafe<Array<{ pending_id: string; reservada_al_alta: boolean; reservas: string }>>(
        runbookDiagnosticSql(),
      );
    });

    const ids = rows.map((row) => row.pending_id);
    expect(ids).not.toContain(terminal.id);
    // `arrived` comparte el lote con la entrada de hace 70 min: una entrada
    // posterior al alta de `arrived` (80 min) y de `phantom` (90 min). Ambos
    // quedan fuera: el diagnóstico es conservador igual que la herramienta.
    expect(ids).not.toContain(arrived.id);
    expect(ids).not.toContain(phantom.id);

    const otherProduct = await product("DIAGNOSTICO FANTASMA");
    const otherBatch = await legacyBatch(otherProduct, 2);
    const pure = await phantomPending(otherProduct, otherBatch.id, 2, 2);
    const after = await prisma.$queryRawUnsafe<Array<{ pending_id: string; reservada_al_alta: boolean; reservas: string }>>(
      runbookDiagnosticSql(),
    );
    const row = after.find((candidate) => candidate.pending_id === pure.id);
    expect(row?.reservada_al_alta).toBe(true);
    expect(row?.reservas).toContain(`${otherBatch.batchCode}: 2 u de 2 (+13 ms)`);
  });
});

// --------------------------------------------------------------------------
// El guion ejecutable: arranca con tsx fuera de vitest, aplica las guardas de
// host y confirmación, y su código de salida es el que lee el runbook.
// --------------------------------------------------------------------------
describe("release-phantom-claims.ts · CLI", () => {
  function cli(args: string[], env: Record<string, string | undefined>) {
    try {
      const output = execFileSync("pnpm", ["exec", "tsx", "prisma/release-phantom-claims.ts", ...args], {
        cwd: APP_DIRECTORY,
        env: { ...process.env, DEPLOY_TARGET: undefined, HOST_HOSTNAME: undefined, CONFIRM_REPAIR_APPLY: undefined, ...env },
        encoding: "utf8",
        stdio: "pipe",
      });
      return { status: 0, output };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? -1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
    }
  }

  it("guardas de host y confirmación, dry-run y apply de punta a punta", async () => {
    const productId = await product("CLI");
    const batch = await legacyBatch(productId, 2);
    const pending = await phantomPending(productId, batch.id, 2, 2);
    const args = [`--actor=${actorId}`, `--pendings=${pending.id}`];
    const before = await snapshot();

    expect(cli(args, {}).status).toBe(2);
    const mismatch = cli(args, { DEPLOY_TARGET: "vps-produccion", HOST_HOSTNAME: "vps-pruebas" });
    expect(mismatch.status).toBe(1);
    expect(mismatch.output).toContain("vps-pruebas");
    const host = { DEPLOY_TARGET: "vps-pruebas", HOST_HOSTNAME: "vps-pruebas" };
    expect(cli([...args, "--apply"], host).status).toBe(2);
    expect(cli([...args, "--apply"], { ...host, CONFIRM_REPAIR_APPLY: "si" }).status).toBe(2);
    expect(await snapshot()).toEqual(before);

    const dry = cli(args, host);
    expect(dry.status).toBe(0);
    expect(dry.output).toContain("DRY-RUN");
    expect(dry.output).toContain(pending.id);
    expect(dry.output).toContain("DISPONIBLE_COMPLETO → ESPERANDO");
    expect(await snapshot()).toEqual(before);

    const applied = cli([...args, "--apply"], { ...host, CONFIRM_REPAIR_APPLY: PHANTOM_CLAIM_RELEASE_CONFIRMATION });
    expect(applied.status).toBe(0);
    expect(await prisma.pendingInventoryReservation.count({ where: { pendingId: pending.id } })).toBe(0);
    expect((await prisma.pending.findUniqueOrThrow({ where: { id: pending.id } })).availabilityStatus).toBe(
      "ESPERANDO",
    );
  });
});
