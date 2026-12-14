import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db/prisma";
import { getSellableStock } from "@/server/services/product-batch.service";
import { adjustBatchQuantity } from "@/server/services/inventory-adjustment.service";
import { registerInventoryEntry } from "@/server/services/inventory-entry.service";
import { deliverPending, registerPending, updatePending } from "@/server/services/pending.service";

// --------------------------------------------------------------------------
// Concurrency of the physical-total invariant (#332, JD-A-003/JD-B-001,
// JD-A-004). Batches are created so that id order and expiry order disagree:
// any path that locks batches in its own order deadlocks against another.
// --------------------------------------------------------------------------

const ITERATIONS = 5;
let ownerId = "";
let productId = "";

beforeAll(async () => {
  const stamp = randomUUID().slice(0, 8);
  ownerId = (await prisma.user.create({ data: { email: `lock-${stamp}@test.local`, name: "Gerencia" } })).id;
  productId = (await prisma.product.create({
    data: { orionCode: `LCK${stamp}`, code: `LCK-${stamp}`, name: "Producto", unit: "unidad" },
  })).id;
});

async function cleanup() {
  await prisma.notificationOutbox.deleteMany({ where: { recipientId: ownerId } });
  await prisma.pendingInventoryReservation.deleteMany({ where: { batch: { productId } } });
  await prisma.pendingDelivery.deleteMany({ where: { pending: { productId } } });
  await prisma.inventoryAllocation.deleteMany({ where: { missingItem: { productId } } });
  await prisma.missingItem.deleteMany({ where: { productId } });
  await prisma.auditLog.deleteMany({ where: { userId: ownerId } });
  await prisma.operationalCommand.deleteMany({ where: { actorId: ownerId } });
  await prisma.inventoryEntry.deleteMany({ where: { productId } });
  await prisma.productBatch.deleteMany({ where: { productId } });
  await prisma.pending.deleteMany({ where: { productId } });
}

afterEach(cleanup);

afterAll(async () => {
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.deleteMany({ where: { id: ownerId } });
});

/** Two lots: the first created (lower id) expires LATER than the second. */
async function invertedLots(quantity: number) {
  const later = await prisma.productBatch.create({
    data: { productId, batchCode: `LATE-${randomUUID().slice(0, 6)}`, quantity, status: "DISPONIBLE", expiresAt: new Date(Date.now() + 300 * 86_400_000) },
  });
  const sooner = await prisma.productBatch.create({
    data: { productId, batchCode: `SOON-${randomUUID().slice(0, 6)}`, quantity, status: "DISPONIBLE", expiresAt: new Date(Date.now() + 60 * 86_400_000) },
  });
  return { later, sooner };
}

/** An invoiced pending holding one unit on each lot. */
async function invoicedOnBoth(laterId: string, soonerId: string) {
  const pending = await prisma.pending.create({
    data: {
      productId,
      quantity: 2,
      promisedAt: new Date(Date.now() + 86_400_000),
      customerName: "Cliente",
      customerPhone: "3001234567",
      createdById: ownerId,
      customerStatus: "FACTURADO",
      invoicedQuantity: 2,
      inventoryReadyQuantity: 2,
      reservedInventoryQuantity: 2,
      availabilityStatus: "DISPONIBLE_COMPLETO",
    },
  });
  await prisma.pendingInventoryReservation.createMany({
    data: [
      { pendingId: pending.id, batchId: laterId, quantity: 1 },
      { pendingId: pending.id, batchId: soonerId, quantity: 1 },
    ],
  });
  return pending.id;
}

/** A transaction that holds one batch FOR UPDATE until released. */
function holdBatch(batchId: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let setPid!: (pid: number) => void;
  const pid = new Promise<number>((resolve) => {
    setPid = resolve;
  });
  const done = prisma.$transaction(
    async (tx) => {
      const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM product_batches WHERE id = ${batchId} FOR UPDATE`;
      setPid(row!.pid);
      await released;
    },
    { timeout: 30_000 },
  );
  return { pid, release, done };
}

/** Waits until `expected` sessions are blocked, directly or not, behind the holder. */
async function waitForWaiters(holderPid: number, expected: number) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRaw<{ n: bigint }[]>`
      WITH RECURSIVE blocked AS (
        SELECT pid FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
      )
      SELECT count(*)::bigint AS n FROM blocked
    `;
    if (Number(rows[0]?.n ?? 0) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout waiting for ${expected} blocked sessions`);
}

function isDeadlock(result: PromiseSettledResult<unknown>): boolean {
  if (result.status !== "rejected") return false;
  const text = String((result.reason as { message?: string })?.message ?? result.reason);
  return text.includes("40P01") || text.toLowerCase().includes("deadlock");
}

async function assertInvariant() {
  const pendings = await prisma.pending.findMany({
    where: { productId, status: { notIn: ["ENTREGADO", "CANCELADO", "CLOSED_PARTIAL"] } },
  });
  for (const pending of pendings) {
    const live = (await prisma.pendingInventoryReservation.aggregate({
      where: { pendingId: pending.id },
      _sum: { quantity: true },
    }))._sum.quantity ?? 0;
    expect(pending.inventoryReadyQuantity).toBe(pending.deliveredQuantity + live);
    expect(pending.reservedInventoryQuantity).toBe(live);
  }
  const batches = await prisma.productBatch.findMany({ where: { productId } });
  for (const batch of batches) {
    const reserved = (await prisma.pendingInventoryReservation.aggregate({
      where: { batchId: batch.id },
      _sum: { quantity: true },
    }))._sum.quantity ?? 0;
    expect(reserved).toBeLessThanOrEqual(batch.quantity);
  }
}

function registerWaitingPending(quantity: number) {
  return registerPending({
    productId,
    quantity,
    promisedAt: new Date(Date.now() + 86_400_000),
    customerName: "Otro",
    customerPhone: "3001234567",
    createdById: ownerId,
    idempotencyKey: randomUUID(),
  });
}

/** Rejects if `promise` is still pending after `ms`: it is waiting on a lock. */
function settlesWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("orden de bloqueo de lotes", () => {
  // Explicit warehouse confirmation (S1-S2): registration no longer claims
  // shelf stock, so it takes no batch lock at all and cannot join a lock cycle.
  // The concurrency that used to sit at registration now sits at the explicit
  // inventory entry, which allocates and reserves for the waiting pending while
  // a delivery of the same product is blocked on a held batch.
  it(`entrega, alta y entrada del mismo producto a la vez, en ${ITERATIONS} vueltas: sin deadlock`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { later, sooner } = await invertedLots(3);
      const pendingId = await invoicedOnBoth(later.id, sooner.id);

      // Delivery queues on the held sooner lot.
      const hold = holdBatch(sooner.id);
      const holderPid = await hold.pid;
      const delivery = deliverPending({ id: pendingId, quantity: 2, deliveredById: ownerId });
      await waitForWaiters(holderPid, 1);

      // Registration must not wait behind any batch lock: it claims nothing.
      const { pending: waiting } = await settlesWithin(
        registerWaitingPending(2),
        10_000,
        "registration",
      );
      const born = await prisma.pending.findUniqueOrThrow({ where: { id: waiting.id } });
      expect(born.availabilityStatus).toBe("ESPERANDO");
      expect(born.reservedInventoryQuantity).toBe(0);

      // The explicit entry runs while the delivery is still blocked.
      const entry = registerInventoryEntry({
        productId,
        quantity: 2,
        batchCode: `ENTRY-${randomUUID().slice(0, 6)}`,
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        createdById: ownerId,
        idempotencyKey: randomUUID(),
      });
      hold.release();
      await hold.done;

      const results = await Promise.allSettled([delivery, entry]);

      expect(results.filter(isDeadlock)).toHaveLength(0);
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      const covered = await prisma.pending.findUniqueOrThrow({ where: { id: waiting.id } });
      expect(covered.inventoryReadyQuantity).toBe(2);
      expect(covered.availabilityStatus).toBe("DISPONIBLE_COMPLETO");
      await assertInvariant();
      await cleanup();
    }
  });

  // A quantity correction is not a warehouse event and must not queue behind
  // an unrelated historical batch lock. Delivery still waits for the physical
  // batch it consumes; the correction finishes independently, leaves the
  // pending waiting and grows only its missing rail.
  it(`entrega y corrección sin reclamo histórico, en ${ITERATIONS} vueltas: sin deadlock`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { later, sooner } = await invertedLots(3);
      const pendingId = await invoicedOnBoth(later.id, sooner.id);
      const { pending: waiting } = await registerWaitingPending(1);

      const hold = holdBatch(sooner.id);
      const holderPid = await hold.pid;
      const correction = await settlesWithin(
        updatePending({
          id: waiting.id,
          productId,
          quantity: 2,
          promisedAt: waiting.promisedAt,
          protectedFields: { state: "valid", values: { customerName: "Otro", customerPhone: "3001234567" } },
          manualSellerNameSent: false,
          expectedUpdatedAt: waiting.updatedAt,
          actorId: ownerId,
          canManageAll: true,
          canEditAll: true,
          canOrder: true,
        }),
        10_000,
        "correction without historical claim",
      );
      expect(correction.outcome).toBe("UPDATED");
      const corrected = await prisma.pending.findUniqueOrThrow({ where: { id: waiting.id } });
      expect(corrected.inventoryReadyQuantity).toBe(0);
      expect(corrected.reservedInventoryQuantity).toBe(0);
      expect(corrected.availabilityStatus).toBe("ESPERANDO");

      const delivery = deliverPending({ id: pendingId, quantity: 2, deliveredById: ownerId });
      await waitForWaiters(holderPid, 1);
      hold.release();
      await hold.done;
      const result = await delivery;

      expect(result.rejection).toBeNull();
      expect(result.pending?.status).toBe("ENTREGADO");
      await assertInvariant();
      await cleanup();
    }
  });

  it(`ajuste de un lote y entrega en otro a la vez, en ${ITERATIONS} vueltas: sin deadlock`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { later, sooner } = await invertedLots(3);
      const pendingId = await invoicedOnBoth(later.id, sooner.id);

      const results = await Promise.allSettled([
        adjustBatchQuantity({
          batchId: later.id,
          actorId: ownerId,
          targetQuantity: 1,
          reason: "CONTEO_FISICO",
          note: null,
          idempotencyKey: randomUUID(),
        }),
        deliverPending({ id: pendingId, quantity: 1, deliveredById: ownerId }),
      ]);

      expect(results.filter(isDeadlock)).toHaveLength(0);
      await assertInvariant();
      await cleanup();
    }
  });
});

describe("stock vendible", () => {
  it("descuenta las unidades reservadas para pendientes abiertos", async () => {
    const { later, sooner } = await invertedLots(3);
    await invoicedOnBoth(later.id, sooner.id);

    // 6 physical units, 2 reserved for the pending.
    await expect(getSellableStock(productId)).resolves.toBe(4);
  });
});
