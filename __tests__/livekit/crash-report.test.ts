import { describe, it, expect, vi } from "vitest";

const createRoom = vi.fn();
vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: vi.fn().mockImplementation(function () {
    return { createRoom };
  }),
}));

import { CRASH_ROOM_PREFIX, describeError, reportWorkerCrash } from "../../lib/livekit/crash-report";

const ENV = { LIVEKIT_URL: "wss://x.livekit.cloud", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s" } as unknown as NodeJS.ProcessEnv;

describe("worker crash reporting", () => {
  it("describes the error with its stage and runtime", () => {
    const d = JSON.parse(describeError("vad", new Error("libonnxruntime.so: cannot open")));
    expect(d).toMatchObject({ stage: "vad", message: "libonnxruntime.so: cannot open" });
    expect(d.platform).toBe(`${process.platform}-${process.arch}`);
  });

  it("creates a marker room whose metadata carries the error", async () => {
    createRoom.mockResolvedValueOnce({});
    await reportWorkerCrash("job", new Error("boom"), ENV);
    const arg = createRoom.mock.calls.at(-1)![0];
    expect(arg.name.startsWith(`${CRASH_ROOM_PREFIX}job-`)).toBe(true);
    expect(JSON.parse(arg.metadata).message).toBe("boom");
  });

  it("does nothing without LiveKit credentials and never throws", async () => {
    createRoom.mockClear();
    await reportWorkerCrash("job", new Error("x"), {} as unknown as NodeJS.ProcessEnv);
    expect(createRoom).not.toHaveBeenCalled();
    createRoom.mockRejectedValueOnce(new Error("network"));
    await expect(reportWorkerCrash("job", new Error("x"), ENV)).resolves.toBeUndefined();
  });
});
