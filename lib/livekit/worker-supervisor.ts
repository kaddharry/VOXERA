import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

/** The worker runs inside the backend process tree when LiveKit is configured; LIVEKIT_WORKER=off opts out (e.g. a dedicated worker host). */
export function livekitWorkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LIVEKIT_WORKER?.trim().toLowerCase() === "off") return false;
  return !!(env.LIVEKIT_URL?.trim() && env.LIVEKIT_API_KEY?.trim() && env.LIVEKIT_API_SECRET?.trim());
}

/** Restart delay after the n-th quick failure: 2s, 4s, 8s … capped at 60s. */
export function restartDelayMs(failures: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

let child: ChildProcess | null = null;
let stopping = false;
let failures = 0;

/**
 * Starts the LiveKit agent worker (lib/livekit/agent.ts) as a child of this process and keeps it alive, so
 * deploying the backend also deploys the voice agent. It is a separate process on purpose: a crash or a slow
 * model load in the worker can never stall the web app or the Twilio media streams.
 */
export function startLivekitWorker(): void {
  if (!livekitWorkerEnabled() || child || stopping) return;
  const tsx = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  const startedAt = Date.now();
  child = spawn(process.execPath, [tsx, path.join("lib", "livekit", "agent.ts"), "start"], { stdio: "inherit", env: process.env });
  console.log(`[LiveKit] agent worker started (pid ${child.pid})`);
  child.on("exit", (code, signal) => {
    child = null;
    if (stopping) return;
    failures = Date.now() - startedAt > 60_000 ? 1 : failures + 1;
    const delay = restartDelayMs(failures);
    console.error(`[LiveKit] agent worker exited (code ${code ?? signal}); restarting in ${delay}ms`);
    setTimeout(startLivekitWorker, delay).unref();
  });
}

export function stopLivekitWorker(): void {
  stopping = true;
  child?.kill("SIGTERM");
}

for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, stopLivekitWorker);
process.once("exit", stopLivekitWorker);
