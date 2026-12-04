import { describe, it, expect, vi } from "vitest";
import { alertDuplicateKey, groupDuplicateAlerts, raiseFollowUpAlert, resolveAlert, type AlertRecord } from "../../lib/db/alerts";

const base = { clientId: "c", followUpTaskId: null, callId: null, sessionId: null, status: "open" as const, resolvedAt: null, resolutionNotes: null };
const alert = (id: string, patientId: string | null, reason: string, createdAt: number, priority: AlertRecord["priority"] = "normal"): AlertRecord =>
  ({ ...base, id, patientId, reason, createdAt, priority });

describe("alert duplicates", () => {
  it("treats the same problem with different quotes/counts as one", () => {
    expect(alertDuplicateKey(alert("a", "p1", 'Caller sounded pain: "My knee is swollen"', 1)))
      .toBe(alertDuplicateKey(alert("b", "p1", 'Caller sounded pain: "My leg is paining so much"', 2)));
    expect(alertDuplicateKey(alert("a", "p1", "All 2 attempts for the day were used without completing the follow-up (last result: no answer).", 1)))
      .toBe(alertDuplicateKey(alert("b", "p1", "All 3 attempts for the day were used without completing the follow-up (last result: call failed to connect).", 2)));
  });

  it("keeps different patients and different problems apart", () => {
    expect(alertDuplicateKey(alert("a", "p1", 'Caller sounded pain: "x"', 1))).not.toBe(alertDuplicateKey(alert("b", "p2", 'Caller sounded pain: "x"', 1)));
    expect(alertDuplicateKey(alert("a", "p1", "Escalation (tier2): Repeated frustration — acknowledge first", 1)))
      .not.toBe(alertDuplicateKey(alert("b", "p1", "Escalation (tier2): User shows escalating distress — acknowledge", 1)));
  });

  it("shows one row per problem with a count, newest first, highest priority", () => {
    const grouped = groupDuplicateAlerts([
      alert("new", "p1", "Escalation (tier2): Repeated frustration", 3),
      alert("other", "p2", "No agent assigned to this follow-up or the patient.", 2),
      alert("old", "p1", "Escalation (tier2): Repeated frustration", 1, "high"),
    ]);
    expect(grouped.map((a) => a.id)).toEqual(["new", "other"]);
    expect(grouped[0]).toMatchObject({ duplicateCount: 2, duplicateIds: ["new", "old"], firstSeenAt: 1, priority: "high" });
  });

  it("does not merge resolved history", () => {
    const resolved = { ...alert("r", "p1", "X", 1), status: "resolved" as const };
    expect(groupDuplicateAlerts([alert("o", "p1", "X", 2), resolved])).toHaveLength(2);
  });
});

/** Tiny chainable stand-in for the Supabase query builder. */
function fakeDb(rows: Array<Record<string, unknown>>) {
  const calls: Array<{ op: string; values?: unknown; ids?: unknown }> = [];
  const db = {
    calls,
    from: () => {
      let op = "select"; let values: unknown; const filters: Array<[string, unknown]> = []; let ids: unknown;
      const q: any = {
        select: () => q, order: () => q, limit: () => q,
        eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
        is: (k: string, v: unknown) => { filters.push([k, v]); return q; },
        in: (_k: string, v: unknown) => { ids = v; return q; },
        insert: (v: unknown) => { calls.push({ op: "insert", values: v }); return Promise.resolve({ error: null }); },
        update: (v: unknown) => { op = "update"; values = v; return q; },
        single: () => { calls.push({ op, values, ids }); return Promise.resolve({ data: rows.find((r) => filters.some(([k, v]) => k === "id" && r.id === v)), error: null }); },
        then: (res: any) => { calls.push({ op, values, ids }); const data = rows.filter((r) => filters.every(([k, v]) => k === "clientId" || r[k] === v)); return Promise.resolve({ data, error: null }).then(res); },
      };
      return q;
    },
  };
  return db;
}

describe("writing and resolving", () => {
  it("refreshes the patient's open follow-up alert instead of inserting another", async () => {
    const db = fakeDb([{ id: "old", patientId: "p1", status: "open", priority: "normal", reason: "All 2 attempts for the day were used without completing the follow-up (last result: no answer)." }]);
    await raiseFollowUpAlert(db as any, { id: "new", clientId: "c", patientId: "p1", followUpTaskId: "t2", callId: null, sessionId: null, priority: "normal", reason: "All 3 attempts for the day were used without completing the follow-up (last result: no answer)." });
    expect(db.calls.some((c) => c.op === "insert")).toBe(false);
    expect(db.calls.find((c) => c.op === "update")?.values).toMatchObject({ followUpTaskId: "t2" });
  });

  it("still inserts a genuinely new problem", async () => {
    const db = fakeDb([]);
    await raiseFollowUpAlert(db as any, { id: "new", clientId: "c", patientId: "p1", followUpTaskId: "t2", callId: null, sessionId: null, priority: "normal", reason: "No agent assigned to this follow-up or the patient." });
    expect(db.calls.filter((c) => c.op === "insert")).toHaveLength(1);
  });

  it("resolving one alert also resolves its open repeats", async () => {
    const rows = [
      { id: "a", patientId: "p1", status: "open", reason: 'Caller sounded pain: "leg"' },
      { id: "b", patientId: "p1", status: "open", reason: 'Caller sounded pain: "knee"' },
      { id: "c", patientId: "p1", status: "open", reason: "No agent assigned to this follow-up or the patient." },
    ];
    const db = fakeDb(rows);
    await resolveAlert(db as any, "a", "c");
    const groupUpdate = db.calls.find((c) => c.op === "update" && Array.isArray(c.ids));
    expect(groupUpdate?.ids).toEqual(expect.arrayContaining(["b"]));
    expect(groupUpdate?.ids).not.toContain("c");
  });
});
