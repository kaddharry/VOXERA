import { describe, it, expect } from "vitest";
import { livekitWorkerEnabled, restartDelayMs } from "../../lib/livekit/worker-supervisor";

const full = { LIVEKIT_URL: "wss://x.livekit.cloud", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s" } as unknown as NodeJS.ProcessEnv;

describe("livekitWorkerEnabled", () => {
  it("starts only when all three LiveKit values are set", () => {
    expect(livekitWorkerEnabled(full)).toBe(true);
    expect(livekitWorkerEnabled({ ...full, LIVEKIT_API_SECRET: "" } as NodeJS.ProcessEnv)).toBe(false);
    expect(livekitWorkerEnabled({} as NodeJS.ProcessEnv)).toBe(false);
  });
  it("can be switched off", () => {
    expect(livekitWorkerEnabled({ ...full, LIVEKIT_WORKER: "OFF" } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("restartDelayMs", () => {
  it("backs off and caps at a minute", () => {
    expect([1, 2, 3, 4].map(restartDelayMs)).toEqual([2000, 4000, 8000, 16000]);
    expect(restartDelayMs(20)).toBe(60000);
  });
});
