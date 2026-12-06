import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const maybeSingle = vi.fn();
vi.mock("../../lib/db/supabase", () => ({
  supabase: { from: vi.fn(() => ({ select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle })) },
}));

import { parseCallEngine, resolveCallEngine, lookupNumberCallEngine, livekitConfigured } from "../../lib/telephony/call-engine";

describe("resolveCallEngine", () => {
  it("defaults to the custom engine", () => {
    expect(resolveCallEngine({ globalDefault: "custom" })).toBe("custom");
  });
  it("uses the global setting when the number has none", () => {
    expect(resolveCallEngine({ numberEngine: null, globalDefault: "livekit", livekitReady: true })).toBe("livekit");
  });
  it("lets a number override the global setting in both directions", () => {
    expect(resolveCallEngine({ numberEngine: "livekit", globalDefault: "custom", livekitReady: true })).toBe("livekit");
    expect(resolveCallEngine({ numberEngine: "custom", globalDefault: "livekit", livekitReady: true })).toBe("custom");
  });
  it("ignores an unknown number value", () => {
    expect(resolveCallEngine({ numberEngine: "bogus", globalDefault: "custom" })).toBe("custom");
  });
  it("never sends a call to LiveKit when LiveKit is not configured", () => {
    expect(resolveCallEngine({ numberEngine: "livekit", globalDefault: "livekit", livekitReady: false })).toBe("custom");
  });
});

describe("parseCallEngine / livekitConfigured", () => {
  it("accepts only the two engines, case-insensitively", () => {
    expect(parseCallEngine(" LiveKit ")).toBe("livekit");
    expect(parseCallEngine("custom")).toBe("custom");
    expect(parseCallEngine("")).toBeNull();
    expect(parseCallEngine(undefined)).toBeNull();
  });
  it("needs a SIP URI", () => {
    expect(livekitConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(livekitConfigured({ LIVEKIT_SIP_URI: "sip:x.sip.livekit.cloud" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("lookupNumberCallEngine", () => {
  beforeEach(() => maybeSingle.mockReset());
  it("returns the number's engine", async () => {
    maybeSingle.mockResolvedValue({ data: { callEngine: "livekit" }, error: null });
    expect(await lookupNumberCallEngine("+15551234567")).toBe("livekit");
  });
  it("returns null when the column is missing (migration not applied)", async () => {
    maybeSingle.mockResolvedValue({ data: null, error: { message: 'column "callEngine" does not exist' } });
    expect(await lookupNumberCallEngine("+15551234567")).toBeNull();
  });
  it("returns null when the database throws, so the call is still answered", async () => {
    maybeSingle.mockImplementationOnce(() => { throw new Error("down"); });
    expect(await lookupNumberCallEngine("+15551234567")).toBeNull();
  });
  it("skips the lookup for an empty number", async () => {
    expect(await lookupNumberCallEngine("")).toBeNull();
    expect(maybeSingle).not.toHaveBeenCalled();
  });
});

describe("CONFIG.callEngine.default (CALL_ENGINE)", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  const load = async (value?: string) => {
    vi.resetModules();
    if (value === undefined) vi.unstubAllEnvs(); else vi.stubEnv("CALL_ENGINE", value);
    return (await import("../../lib/config")).CONFIG.callEngine.default;
  };
  it("is custom when unset", async () => expect(await load()).toBe("custom"));
  it("is livekit when set", async () => expect(await load("livekit")).toBe("livekit"));
  it("treats a typo as custom", async () => expect(await load("livekitt")).toBe("custom"));
});
