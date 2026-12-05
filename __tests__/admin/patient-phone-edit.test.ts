import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { normalizePatientPhone } from "../../lib/patients/phone";

describe("normalizePatientPhone", () => {
  it("turns the ways staff type a number into +E.164", () => {
    expect(normalizePatientPhone("+91 98765 43210")).toBe("+919876543210");
    expect(normalizePatientPhone("9876543210")).toBe("+919876543210");
    expect(normalizePatientPhone("098765-43210")).toBe("+919876543210");
    expect(normalizePatientPhone("919876543210")).toBe("+919876543210");
    expect(normalizePatientPhone("+1 (415) 555-0100")).toBe("+14155550100");
  });
  it("rejects things that aren't phone numbers", () => {
    for (const bad of ["", "abc", "12345", "+0123456789", "98765 4321x", "1234567890"]) expect(normalizePatientPhone(bad)).toBeNull();
  });
});

const updatePatient = vi.hoisted(() => vi.fn());
const clashRows = vi.hoisted(() => ({ rows: [] as Array<{ id: string; name: string }> }));
vi.mock("../../lib/db/patients", async (orig) => ({ ...(await orig<typeof import("../../lib/db/patients")>()), updatePatient }));
vi.mock("../../lib/auth/access", () => ({
  requireAccess: vi.fn(async () => {
    const q: any = { select: () => q, eq: () => q, neq: () => q, limit: async () => ({ data: clashRows.rows }) };
    return { ok: true, access: { clientId: "c1", tenantId: "t1", db: { from: () => q } } };
  }),
}));

import { PATCH } from "../../app/api/admin/patients/[id]/route";
const patch = (body: unknown) => PATCH(
  new NextRequest("http://x/api/admin/patients/p1", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: "p1" }) },
);

describe("PATCH /api/admin/patients/[id] phone", () => {
  beforeEach(() => { vi.clearAllMocks(); clashRows.rows = []; updatePatient.mockImplementation(async (_db, id, _c, f) => ({ id, ...f })); });

  it("saves a new number in +E.164 form", async () => {
    const res = await patch({ phone: "98765 43210" });
    expect(res.status).toBe(200);
    expect(updatePatient).toHaveBeenCalledWith(expect.anything(), "p1", "c1", { phone: "+919876543210" });
    expect((await res.json()).patient.phone).toBe("+919876543210");
  });

  it("rejects an invalid number without saving", async () => {
    const res = await patch({ phone: "12345" });
    expect(res.status).toBe(400);
    expect(updatePatient).not.toHaveBeenCalled();
  });

  it("refuses a number another patient already has", async () => {
    clashRows.rows = [{ id: "p2", name: "Riva" }];
    const res = await patch({ phone: "+919876543210" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Riva already has this number/);
    expect(updatePatient).not.toHaveBeenCalled();
  });

  it("still saves the other fields as before", async () => {
    const res = await patch({ condition: "Post-op", riskLevel: "high" });
    expect(res.status).toBe(200);
    expect(updatePatient).toHaveBeenCalledWith(expect.anything(), "p1", "c1", { condition: "Post-op", riskLevel: "high" });
  });
});
