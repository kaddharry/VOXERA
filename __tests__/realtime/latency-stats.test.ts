import { describe, it, expect, beforeEach, vi } from "vitest";
import { TurnMarks } from "../../lib/realtime/turn-latency";
import { recordTurnLatency, latencySummary, resetLatencyStats } from "../../lib/realtime/latency-stats";

describe("TurnMarks.sttToAudioMs", () => {
  it("measures final transcript -> first audio, excluding the caller's own speech", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const marks = new TurnMarks(10_000, 8_000); // caller stopped 2s before the transcript
    vi.setSystemTime(10_300); marks.firstClause();
    vi.setSystemTime(10_450); marks.ttsSend();
    vi.setSystemTime(10_600);
    const first = marks.firstAudio()!;
    expect(first.sttToAudioMs).toBe(600);
    expect(first.firstWordMs).toBe(2600);
    expect(first.listenMs).toBe(2000);
    expect(marks.firstAudio()).toBeUndefined();
    vi.useRealTimers();
  });
  it("is undefined before any audio went out", () => {
    expect(new TurnMarks(Date.now(), 0).snapshot().sttToAudioMs).toBeUndefined();
  });
});

describe("latencySummary", () => {
  beforeEach(resetLatencyStats);
  it("reports per-engine percentiles side by side", () => {
    [900, 1000, 1100, 1200, 5000].forEach((ms) => recordTurnLatency("custom", { sttToAudioMs: ms }));
    [400, 500, 600].forEach((ms) => recordTurnLatency("livekit", { sttToAudioMs: ms }));
    const [custom, livekit] = latencySummary();
    expect(custom).toMatchObject({ engine: "custom", turns: 5, p50Ms: 1100, p95Ms: 5000 });
    expect(livekit).toMatchObject({ engine: "livekit", turns: 3, p50Ms: 500, meanMs: 500 });
  });
  it("ignores turns with no measurement and reports empty engines as null", () => {
    recordTurnLatency("custom", {});
    expect(latencySummary()[0]).toMatchObject({ turns: 0, p50Ms: null });
  });
});
