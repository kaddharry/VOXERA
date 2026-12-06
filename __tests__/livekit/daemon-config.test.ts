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
    expect(fs.existsSync(path.join(ROOT, "lib/livekit/agent.ts"))).toBe(true);
  });
});
