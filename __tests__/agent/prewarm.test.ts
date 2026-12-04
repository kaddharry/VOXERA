import { describe, it, expect, vi } from "vitest";

describe("first-turn prewarm", () => {
  it("starts every per-call lookup once, and never throws when they fail", async () => {
    vi.resetModules();
    const calls: string[] = [];
    vi.doMock("../../lib/db/agent-cache", () => ({
      getAgentWithTenantCached: async () => { calls.push("agent"); return { id: "a", tenant_auth_user_id: "t", tenant_id: "tid", enabledTools: [] }; },
      getPatientCallContextCached: async () => { calls.push("patient"); throw new Error("db down"); },
      getCarePlanContextCached: async () => { calls.push("careplan"); return ""; },
    }));
    vi.doMock("../../lib/learning", () => ({ getLearningContext: async () => { calls.push("learning"); return ""; }, buildLearningContext: () => "", applyExtraction: () => {}, validateExtraction: () => {} }));
    vi.doMock("../../lib/knowledge/inline", () => ({ getInlineKnowledgeBase: async () => { calls.push("kb"); return null; } }));
    vi.doMock("../../lib/agent/booking-context", () => ({ buildBookingContext: async () => { calls.push("booking"); return ""; } }));
    const mod = await import("../../lib/agent/orchestrator");
    mod.prewarmCallContext({ agentId: "a", patientId: "p", clientId: "c" });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.sort()).toEqual(["agent", "booking", "careplan", "kb", "learning", "patient"]);
  });
});
