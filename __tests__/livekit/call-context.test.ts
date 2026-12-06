import { describe, it, expect, vi } from "vitest";
vi.mock("../../lib/db/supabase", () => ({ supabase: {} }));
import { encodeContextHeader, decodeContextHeader, resolveCallContext, CONTEXT_ATTRIBUTE } from "../../lib/livekit/call-context";
import { lastUserText } from "../../lib/livekit/chat-text";
import { buildLivekitSipTwiml } from "../../lib/telephony/twilio";

describe("context header", () => {
  it("round-trips routing details and drops empties", () => {
    const h = encodeContextHeader({ clientId: "c1", agentId: "a1", patientId: undefined, caller: "+1555" });
    expect(decodeContextHeader(h)).toEqual({ clientId: "c1", agentId: "a1", patientId: undefined, caller: "+1555" });
    expect(h).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  it("survives garbage", () => {
    expect(decodeContextHeader("%%%")).toEqual({});
    expect(decodeContextHeader(undefined)).toEqual({});
  });
});

describe("resolveCallContext", () => {
  it("uses the header and the Twilio CallSid", async () => {
    const ctx = await resolveCallContext(
      { [CONTEXT_ATTRIBUTE]: encodeContextHeader({ clientId: "c1", agentId: "a1", patientId: "p1", caller: "+1555" }), "sip.twilio.callSid": "CA123" },
      { byDialedNumber: vi.fn() },
    );
    expect(ctx).toMatchObject({ callSid: "CA123", clientId: "c1", agentId: "a1", patientId: "p1", callerNumber: "+1555", userId: "caller-1555" });
    expect(ctx.sessionId).toMatch(/^tel-/);
  });
  it("falls back to the dialed number when the header is missing", async () => {
    const byDialedNumber = vi.fn().mockResolvedValue({ clientId: "c9", agentId: "a9" });
    const ctx = await resolveCallContext({ "sip.trunkPhoneNumber": "+1800", "sip.phoneNumber": "+1222", "sip.twilio.callSid": "CA1" }, { byDialedNumber });
    expect(byDialedNumber).toHaveBeenCalledWith("+1800");
    expect(ctx).toMatchObject({ clientId: "c9", agentId: "a9", callerNumber: "+1222" });
  });
  it("falls back to DEFAULT_CLIENT_ID/demo when nothing resolves", async () => {
    const ctx = await resolveCallContext({}, { byDialedNumber: vi.fn().mockResolvedValue(null) });
    expect(ctx.clientId).toBe(process.env.DEFAULT_CLIENT_ID || "demo");
    expect(ctx.callerNumber).toBe("unknown");
  });
});

describe("playground participant (no SIP attributes)", () => {
  it("uses LIVEKIT_TEST_AGENT_ID, but a SIP call never does", async () => {
    vi.stubEnv("LIVEKIT_TEST_AGENT_ID", "agent-test");
    const lookups = { byDialedNumber: vi.fn().mockResolvedValue(null) };
    expect((await resolveCallContext({}, lookups)).agentId).toBe("agent-test");
    expect((await resolveCallContext({ "sip.callID": "x" }, lookups)).agentId).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe("lastUserText", () => {
  it("returns the latest user message", () => {
    expect(lastUserText({ items: [{ role: "user", textContent: "old" }, { role: "assistant", textContent: "hmm" }, { role: "user", textContent: " latest " }] })).toBe("latest");
    expect(lastUserText({ items: [{ role: "user", content: ["a", { x: 1 }, "b"] }] })).toBe("a b");
    expect(lastUserText({ items: [] })).toBe("");
  });
});

describe("buildLivekitSipTwiml", () => {
  it("dials LiveKit's SIP endpoint with credentials and the context header", () => {
    const xml = buildLivekitSipTwiml("sip:abc.sip.livekit.cloud", "+1800", { clientId: "c1", caller: "+1555" }, { username: "u", password: "p" });
    expect(xml).toContain("<Dial>");
    expect(xml).toContain('username="u"');
    expect(xml).toContain("sip:+1800@abc.sip.livekit.cloud;transport=tcp?X-Voxera-Ctx=");
  });
});
