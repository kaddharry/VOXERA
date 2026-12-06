/**
 * Make worker crashes visible without the host's log viewer.
 *
 * When the worker runs somewhere we cannot read logs (a Vercel Daemon), LiveKit only reports
 * "agent ended before it joined". To see the real error, a failing job process creates an empty
 * marker room named `voxera-crash-<stage>-<time>` whose metadata holds the error. Read it with the
 * LiveKit API (RoomServiceClient.listRooms) or the LiveKit dashboard's Rooms page. Best effort: it never throws.
 */
import { RoomServiceClient } from "livekit-server-sdk";

export const CRASH_ROOM_PREFIX = "voxera-crash-";

export function describeError(stage: string, err: unknown): string {
  const e = err instanceof Error ? err : new Error(String(err));
  return JSON.stringify({
    stage,
    message: e.message.slice(0, 500),
    stack: (e.stack ?? "").slice(0, 1500),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    at: new Date().toISOString(),
  });
}

export async function reportWorkerCrash(stage: string, err: unknown, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = env;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) return;
  try {
    const rooms = new RoomServiceClient(LIVEKIT_URL.replace(/^ws/, "http"), LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
    await rooms.createRoom({
      name: `${CRASH_ROOM_PREFIX}${stage}-${Date.now()}`,
      emptyTimeout: 6 * 60 * 60,
      metadata: describeError(stage, err),
    });
  } catch {
    // Reporting must never be the thing that breaks the worker.
  }
}

let installed = false;

/** Report uncaught errors in this process (call once per job process), then let it exit as it would have. */
export function installCrashReporter(stage: string): void {
  if (installed) return;
  installed = true;
  const report = (err: unknown) => {
    const timer = setTimeout(() => process.exit(1), 3000);
    void reportWorkerCrash(stage, err).finally(() => {
      clearTimeout(timer);
      process.exit(1);
    });
  };
  process.on("uncaughtException", report);
  process.on("unhandledRejection", report);
}
