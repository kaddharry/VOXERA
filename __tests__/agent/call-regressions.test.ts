import { describe, it, expect } from "vitest";
import { resolveCallLanguage } from "../../lib/agent/call-language";
import { formatCarePlan } from "../../lib/agent/care-plan";

describe("live-call regressions (Devansh call)", () => {
  it("noisy Gurmukhi / Gujarati turns never switch an English call", () => {
    const turns = ["Yes, this is a good time", "ਤੁਹਾਡਾ ਦਿਮਾਗ ਤੁਹਾਡੇ ਗੁੱਟਣੇ ਵੇ ਹੈ ਕਿਆ", "ਮੈਨੂੰ ਲੱਗਦਾ ਮੇਰਾ ਹੈ ਕਿ ਇਹ ਠੀਕ", "ਮੈਨੂੰ ਲੱਗਦਾ ਮੇਰਾ ਹੈ ਕਿ ਇਹ ਠੀਕ ਹੈ"];
    expect(resolveCallLanguage(turns)?.language).toBe("english");
  });
  it("the Hindi complaint about Punjabi does not switch the call to Punjabi", () => {
    const s = resolveCallLanguage(["Yes this is a good time", "अभी मैंने बोला पंजाबी मुझे suit नहीं करती, तो फिर पंजाबी में क्या जवाब दे रही है"]);
    expect(s?.language).not.toBe("punjabi");
  });
  it("an explicit Punjabi request still works", () => {
    expect(resolveCallLanguage(["I have a fever since yesterday", "please speak in Punjabi"])?.language).toBe("punjabi");
  });
  it("last call's pain score is never put in the prompt", () => {
    const text = formatCarePlan({
      lastCall: { startedAt: Date.now() - 86_400_000, endedAt: Date.now() - 86_400_000, pain: { present: true, location: "knee", score: 8, description: null }, concerns: [] },
      medications: [], adherence: [], instructions: [],
    } as any);
    expect(text).not.toMatch(/8\s*\/\s*10|\b8\b/);
    expect(text).toContain("pain in the knee");
  });
});

