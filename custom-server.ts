import { createServer, type IncomingMessage } from "http";
import { parse } from "url";
import type { Socket } from "net";
import next from "next";
import { WebSocketServer } from "ws";
import { TestAgentStreamHandler } from "./lib/testagent/stream-handler";
import { DEMO } from "./lib/bootstrap";
import { TelephonyStreamHandler } from "./lib/telephony/stream-handler";
import { warmupModels } from "./lib/warmup";
import { startSchedulerPolling } from "./lib/scheduler/dispatcher";
import { recoverTelephonyState } from "./lib/telephony/call-coordination";
import { runDueJobs } from "./lib/jobs/background-jobs";
import { POST_CALL_JOB, runPostCallJob } from "./lib/telephony/post-call";
import { startLivekitWorker } from "./lib/livekit/worker-supervisor";

// Kicked off as early as possible in process lifetime — see warmup.ts's doc
// comment. Not awaited: server startup shouldn't block on it, but starting
// it here (before app.prepare() even begins) gives it the most possible
// head start against the first real call.
void warmupModels();

/**
 * Local dev MUST run this via `npm run dev:full`, which passes
 * `--env-file=.env.local` to node directly. ES module imports (above) are
 * hoisted and evaluated before any other statement in this file runs, so a
 * `dotenv.config()` call here would execute too late to help — the
 * KeyRotator/Deepgram client/etc. imported transitively above already read
 * process.env at import time. This bit us once already: GROQ_API_KEYS came
 * back empty ("[KeyRotator] No keys found") when this file was briefly run
 * as plain `tsx custom-server.ts`, which silently broke every LLM call on
 * real phone calls placed against that instance. Production doesn't need
 * this — ECS injects env vars into the process before Node even starts.
 */

/**
 * Production entrypoint for the Next.js app, replacing `next start`.
 *
 * Why this exists: Twilio's <Connect><Stream> opens a raw WebSocket to
 * /api/telephony/stream to send/receive call audio. App Router route
 * handlers only ever see complete HTTP request/response cycles — Node's
 * 'upgrade' event (which is how WebSocket handshakes work) never reaches
 * them, regardless of any (req as any).socket tricks inside the handler.
 * Verified live: the old route-handler-based upgrade attempt returned a
 * 500/502 for every WS handshake against the deployed app, meaning every
 * real phone call connected via TwiML but then got silent dead air —
 * audio, transcript, and emotion data never flowed, so nothing ever
 * appeared live in the dashboard or sessions pages.
 *
 * The fix is the standard Next.js custom-server pattern: a plain Node
 * http.Server delegates normal requests to Next's handler, and separately
 * listens for 'upgrade' events to perform the WebSocket handshake itself
 * for the one path that needs it.
 */

const dev = process.env.NODE_ENV !== "production";
const port = parseInt(process.env.PORT || "3000", 10);
const hostname = process.env.HOSTNAME || "0.0.0.0";

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

const telephonyWss = new WebSocketServer({ noServer: true });
const testAgentWss = new WebSocketServer({ noServer: true });

app.prepare().then(() => {
  const server = createServer((req, res) => {
    const parsedUrl = parse(req.url || "/", true);
    handle(req, res, parsedUrl);
  });

  // Next's own dev server needs the 'upgrade' event too — its Hot Module
  // Reload client opens a WebSocket to /_next/hmr. Destroying every upgrade
  // that isn't our telephony path (the original version of this handler)
  // silently broke HMR in dev: the browser console filled with repeated
  // "WebSocket connection to 'ws://localhost:3000/_next/hmr?...' failed"
  // and the page would never pick up file changes without a manual reload.
  // getUpgradeHandler() (stable since Next 13's custom-server support)
  // hands upgrade requests we don't own back to Next itself.
  const nextUpgradeHandler = app.getUpgradeHandler();

  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const { pathname, query } = parse(req.url || "/", true);

    if (pathname === "/api/telephony/stream") {
      telephonyWss.handleUpgrade(req, socket, head, (ws) => {
        const callSid = String(query.callSid || "unknown");
        const clientId = String(query.clientId || "demo");
        const callerNumber = String(query.caller || "unknown");
        const agentId = query.agentId ? String(query.agentId) : undefined;
        const patientId = query.patientId ? String(query.patientId) : undefined;
        console.log(`[TelephonyStream] New connection: callSid=${callSid}${agentId ? ` agentId=${agentId}` : ""}`);
        new TelephonyStreamHandler({ ws, callSid, clientId, callerNumber, agentId, patientId });
      });
    } else if (pathname === "/api/test-agent/stream") {
      // Admin "Live Test Call" drawer. Next's own dev/prod server can't
      // upgrade a route-handler WebSocket (that only works on Vercel via
      // upgradeWebSocket), so this host accepts it directly.
      testAgentWss.handleUpgrade(req, socket, head, (ws) => {
        new TestAgentStreamHandler({
          ws,
          agentId: query.agentId ? String(query.agentId) : undefined,
          clientId: query.clientId ? String(query.clientId) : DEMO.clientId,
          patientId: query.patientId ? String(query.patientId) : undefined,
        });
      });
    } else {
      nextUpgradeHandler(req, socket, head);
    }
  });

  // Next also attaches its own 'upgrade' listener to this server the first
  // time a request goes through getRequestHandler() (next/dist/server/
  // next.js, setupWebSocketHandler). That listener serves dev HMR, but it
  // also runs for /api/telephony/stream, matches the app/api/telephony/
  // stream route and calls socket.end() on the socket upgraded above — the
  // Twilio media stream then closed ~20ms after its 101 handshake and every
  // real call hung up right after "Please hold". Wrap any upgrade listener
  // registered from here on so it never sees the telephony path.
  const addListener = server.on.bind(server);
  server.on = ((event: string, listener: (...args: any[]) => void) => {
    if (event !== "upgrade") return addListener(event, listener);
    return addListener(event, (req: IncomingMessage, socket: Socket, head: Buffer) => {
      const path = parse(req.url || "/").pathname;
      if (path !== "/api/telephony/stream" && path !== "/api/test-agent/stream") listener(req, socket, head);
    });
  }) as typeof server.on;

  server.listen(port, () => {
    console.log(`> VOXERA ready on http://${hostname}:${port} (${dev ? "development" : "production"})`);
    // Follow-up scheduler (migration_v18.sql) — this is the only long-lived
    // Node process the app has, so this is where any durable polling loop
    // belongs, same reasoning as the WebSocket upgrade handler above.
    startSchedulerPolling();
    // LiveKit voice-agent worker, when LIVEKIT_* is configured: deploys and restarts with this server.
    startLivekitWorker();
    // Same recovery the Vercel cron runs (/api/cron/dispatch): expired call
    // slots, abandoned queue entries, unfinished after-call jobs. All state
    // is in Postgres, so this behaves exactly like production.
    setInterval(() => {
      void recoverTelephonyState();
      void runDueJobs({ [POST_CALL_JOB]: runPostCallJob }, 5).catch((err) => console.error("[Jobs] Recovery run failed:", err));
    }, 60_000).unref();
  });
});
