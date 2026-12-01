import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  checkCapability: vi.fn(),
  listArrivalNotices: vi.fn(),
  revalidatePath: vi.fn(),
  seesCustomerIdentityOf: vi.fn(),
}));

// Real rule, observed: the action must ask it per row, with the row's owner.
vi.mock("@/lib/auth/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/permissions")>();
  mocks.seesCustomerIdentityOf.mockImplementation(actual.seesCustomerIdentityOf);
  return { ...actual, seesCustomerIdentityOf: mocks.seesCustomerIdentityOf };
});

// Se mockea para PROBAR que no se llama: es una lectura, y revalidar desde acá
// multiplicaría el trabajo por cada vendedor que tenga la pantalla abierta.
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

vi.mock("@/lib/auth/require-role", () => ({ checkCapability: mocks.checkCapability }));
vi.mock("@/server/services/arrival-notice.service", () => ({
  listArrivalNotices: mocks.listArrivalNotices,
}));

import { listArrivalNoticesAction } from "./arrival-notice.actions";

// --------------------------------------------------------------------------
// El destinatario sale de la SESIÓN, nunca del cliente.
//
// Un `recipientId` por parámetro sería una fuga directa: cualquiera pediría los
// avisos de cualquiera, con el nombre del cliente adentro. La forma más barata
// de que eso no pase es que el parámetro no exista, y estas pruebas lo fijan
// para que nadie lo agregue "por comodidad" más adelante.
// --------------------------------------------------------------------------

const aviso = {
  pendingId: "pend-1",
  productName: "Amoxicilina",
  quantity: 3,
  readyQuantity: 3,
  availabilityStatus: "DISPONIBLE_COMPLETO" as const,
  customerName: "Doña Marta",
  noticedAt: new Date("2026-08-28T12:00:00.000Z"),
  ownerId: "vendedor-1",
};

function sesion(role: string, id = "vendedor-1") {
  return { ok: true, session: { user: { id, role, email: "v@x.test" } } };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listArrivalNotices.mockResolvedValue([aviso]);
});

describe("listArrivalNoticesAction · aislamiento", () => {
  // CASO N — no hay forma de pedir los avisos de otra persona.
  it("consulta SIEMPRE con el id de la sesión", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR", "vendedor-1"));

    await listArrivalNoticesAction();

    expect(mocks.listArrivalNotices).toHaveBeenCalledWith("vendedor-1", { role: "OPERADOR" });
  });

  it("ignora cualquier argumento que el cliente intente pasar", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR", "vendedor-1"));

    // La firma no acepta parámetros; el cast fuerza el intento que haría un
    // cliente manipulado. El id de la sesión tiene que ganar igual.
    await (listArrivalNoticesAction as unknown as (r: string) => Promise<unknown>)(
      "vendedor-2",
    );

    expect(mocks.listArrivalNotices).toHaveBeenCalledWith("vendedor-1", { role: "OPERADOR" });
    expect(mocks.listArrivalNotices.mock.calls.flat()).not.toContain("vendedor-2");
  });

  it("rechaza sin sesión válida y no consulta nada", async () => {
    mocks.checkCapability.mockResolvedValue({ ok: false, reason: "NO_SESSION" });

    const result = await listArrivalNoticesAction();

    expect(result.ok).toBe(false);
    expect(mocks.listArrivalNotices).not.toHaveBeenCalled();
  });
});

describe("listArrivalNoticesAction · identidad del cliente", () => {
  // CASO O — la identidad se decide por fila (2026-09-30): se ve si el rol
  // tiene `canViewCustomerIdentity` o si el pendiente es propio. Los avisos de
  // llegada son SIEMPRE propios —la consulta filtra por `createdById` de la
  // sesión—, así que vendedor y bodega ven el nombre de SU cliente. Antes bodega
  // lo perdía hasta en sus propios avisos.
  it.each(["OPERADOR", "BODEGA"])(
    "%s recibe el nombre de su propio cliente",
    async (role) => {
      mocks.checkCapability.mockResolvedValue(sesion(role));

      const result = await listArrivalNoticesAction();

      expect(result.ok).toBe(true);
      if (result.ok) expect(result.notices[0]?.customerName).toBe("Doña Marta");
    },
  );

  it("lo envía a quien sí puede verlo", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("ADMIN"));

    const result = await listArrivalNoticesAction();

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.notices[0]?.customerName).toBe("Doña Marta");
  });
});

describe("listArrivalNoticesAction · fallos", () => {
  it("devuelve ok:false sin detalle cuando la lectura falla", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR"));
    mocks.listArrivalNotices.mockRejectedValue(new Error("base caída"));

    const result = await listArrivalNoticesAction();

    expect(result).toEqual({ ok: false });
  });

  it("serializa la fecha como epoch para cruzar al cliente", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("ADMIN"));

    const result = await listArrivalNoticesAction();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.notices[0]?.noticedAt).toBe(aviso.noticedAt.getTime());
    }
  });
});

// --------------------------------------------------------------------------
// Un vendedor NUNCA recibe los avisos de otro.
//
// El aislamiento no depende de que la pantalla filtre: depende de con qué id se
// consulta, y ese id sale de la sesión. Dos sesiones distintas tienen que
// producir dos consultas distintas, sin excepción.
// --------------------------------------------------------------------------
describe("listArrivalNoticesAction · un vendedor no ve lo del otro", () => {
  it("cada sesión consulta con SU id", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR", "vendedor-A"));
    await listArrivalNoticesAction();
    expect(mocks.listArrivalNotices).toHaveBeenLastCalledWith("vendedor-A", { role: "OPERADOR" });

    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR", "vendedor-B"));
    await listArrivalNoticesAction();
    expect(mocks.listArrivalNotices).toHaveBeenLastCalledWith("vendedor-B", { role: "OPERADOR" });
  });

  // Decision S2 ("creator and supervisors") replaced the old "personal only"
  // rule. Who counts as supervision is decided by the service from the SESSION
  // role; the action only forwards it and never takes it from the client.
  it.each(["SUPERVISOR", "ADMIN"] as const)(
    "%s queries with its own session id and role, so the service widens it",
    async (role) => {
      mocks.checkCapability.mockResolvedValue(sesion(role, "sup-1"));

      await listArrivalNoticesAction();

      expect(mocks.listArrivalNotices).toHaveBeenCalledWith("sup-1", { role });
    },
  );

  it("a client cannot smuggle a role: the session role wins", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR", "vendedor-1"));

    await (listArrivalNoticesAction as unknown as (r: unknown) => Promise<unknown>)({
      role: "SUPERVISOR",
    });

    expect(mocks.listArrivalNotices).toHaveBeenCalledWith("vendedor-1", { role: "OPERADOR" });
  });
});

describe("listArrivalNoticesAction · supervision sees other creators' notices", () => {
  const foreign = {
    ...aviso,
    pendingId: "pend-2",
    ownerId: "vendedor-2",
    availabilityStatus: "LLEGO_BODEGA" as const,
    readyQuantity: 0,
    customerName: "Don Pedro",
  };

  it("decides customer identity per row, with the row's owner", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("SUPERVISOR", "sup-1"));
    mocks.listArrivalNotices.mockResolvedValue([aviso, foreign]);

    await listArrivalNoticesAction();

    expect(mocks.seesCustomerIdentityOf).toHaveBeenCalledWith("SUPERVISOR", "sup-1", "vendedor-1");
    expect(mocks.seesCustomerIdentityOf).toHaveBeenCalledWith("SUPERVISOR", "sup-1", "vendedor-2");
  });

  it("hides the customer of a foreign row when the rule says no", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("SUPERVISOR", "sup-1"));
    mocks.listArrivalNotices.mockResolvedValue([aviso, foreign]);
    mocks.seesCustomerIdentityOf.mockImplementationOnce(() => true).mockImplementationOnce(() => false);

    const result = await listArrivalNoticesAction();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.notices.map((n) => n.customerName)).toEqual(["Doña Marta", null]);
    }
  });

  it("passes the warehouse-arrival notice through and never ships the owner id", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("SUPERVISOR", "sup-1"));
    mocks.listArrivalNotices.mockResolvedValue([foreign]);

    const result = await listArrivalNoticesAction();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.notices[0]).toMatchObject({
        pendingId: "pend-2",
        availabilityStatus: "LLEGO_BODEGA",
        readyQuantity: 0,
      });
      expect(result.notices[0]).not.toHaveProperty("ownerId");
    }
  });
});

// --------------------------------------------------------------------------
// Es una LECTURA. Lo que no hace importa tanto como lo que hace: se la va a
// llamar en bucle desde el navegador, y una acción de lectura que escribe algo
// —aunque sea revalidar una ruta— multiplica ese trabajo por cada vendedor
// conectado.
// --------------------------------------------------------------------------
describe("listArrivalNoticesAction · no muta nada", () => {
  it("no revalida rutas ni toca la caché", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR"));

    await listArrivalNoticesAction();

    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("devuelve una respuesta mínima: solo los avisos", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("ADMIN"));

    const result = await listArrivalNoticesAction();

    expect(Object.keys(result).sort()).toEqual(["notices", "ok"]);
  });

  it("el rechazo no filtra nada del error interno", async () => {
    mocks.checkCapability.mockResolvedValue(sesion("OPERADOR"));
    mocks.listArrivalNotices.mockRejectedValue(
      new Error("connect ECONNREFUSED 10.0.0.5:5432 — password=secreto"),
    );

    const result = await listArrivalNoticesAction();

    expect(result).toEqual({ ok: false });
    expect(JSON.stringify(result)).not.toContain("ECONNREFUSED");
    expect(JSON.stringify(result)).not.toContain("secreto");
  });
});
