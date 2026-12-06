import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");

describe("LiveKit worker daemon (vercel.json)", () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  const daemon = vercel.daemons?.livekit_agent;

  it("is declared with an image file that exists and a region", () => {
    expect(daemon).toBeTruthy();
    expect(fs.existsSync(path.join(ROOT, daemon.root, daemon.entrypoint))).toBe(true);
    expect(Object.values(daemon.instances).every((n) => typeof n === "number" && n >= 1)).toBe(true);
  });

  it("runs the production worker entry from lib/livekit", () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, daemon.entrypoint), "utf8");
    expect(dockerfile).toMatch(/lib\/livekit\/agent\.ts.*start/);
    expect(dockerfile).toMatch(/COPY lib/);
    // The native WebRTC library needs the system CA bundle, which slim images lack.
    expect(dockerfile).toMatch(/apt-get install[^\n]*ca-certificates/);
    expect(fs.existsSync(path.join(ROOT, "lib/livekit/agent.ts"))).toBe(true);
  });

  it("sizes the worker for a 1 vCPU box: one warm job process, a long start window", () => {
    // The SDK default (min(CPUs, 4) processes, 10 s to start) kills every call on a daemon.
    const src = fs.readFileSync(path.join(ROOT, "lib/livekit/agent.ts"), "utf8");
    expect(src).toMatch(/numIdleProcesses:\s*1\b/);
    expect(src).toMatch(/initializeProcessTimeout:\s*60_000/);
    expect(src).toMatch(/\.\.\.WORKER_RUNTIME_OPTIONS/);
  });
});
