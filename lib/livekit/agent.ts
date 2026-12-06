/**
 * LiveKit Agents worker — the "livekit" calling engine.
 *
 * Run it as its own long-lived process next to the web app:  npm run livekit:agent   (dev: npm run livekit:agent:dev)
 *
 * Call path:  caller → Twilio → SIP trunk → LiveKit SIP → room → this worker.
 * LiveKit does the audio, Silero VAD, turn-taking and interruptions; Deepgram does STT and TTS through LiveKit's
 * plugin. For every finished caller sentence the `llmNode` below calls the SAME handleTurn() the custom engine uses.
 */
import { fileURLToPath } from "node:url";
import { type JobContext, type JobProcess, ServerOptions, cli, defineAgent, voice } from "@livekit/agents";
import * as deepgram from "@livekit/agents-plugin-deepgram";
import * as silero from "@livekit/agents-plugin-silero";
import { supabase } from "../db/supabase";
import { getAgentWithTenantCached } from "../db/agent-cache";
import { announceGreeting, prewarmCallContext } from "../agent/orchestrator";
import { resolveVoiceModel } from "../deepgram/tts";
import { acquireCallSlot, releaseCallSlot, renewCallSlot, CALL_SLOT_RENEW_EVERY_MS } from "../telephony/call-coordination";
import { emitSessionEvent } from "../realtime/emitter";
import { recordTurnLatency } from "../realtime/latency-stats";
import { TurnMarks } from "../realtime/turn-latency";
import { resolveCallContext } from "./call-context";
import { LivekitTurnBridge } from "./turn-bridge";
import { lastUserText } from "./chat-text";
import { installCrashReporter, reportWorkerCrash } from "./crash-report";
import { VoxeraPlaceholderLLM } from "./placeholder-llm";

export const LIVEKIT_AGENT_NAME = process.env.LIVEKIT_AGENT_NAME || "voxera-agent";
const MIN_ENDPOINTING_MS = Number(process.env.LIVEKIT_MIN_ENDPOINTING_MS) || 400;

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    installCrashReporter("job");
    try {
      proc.userData.vad = await silero.VAD.load();
    } catch (err) {
      // Silero runs on onnxruntime's native library. If it cannot load on this host, calls still work:
      // entry() falls back to Deepgram's own end-of-speech detection instead of VAD.
      console.error(JSON.stringify({ service: "livekit", event: "vad_load_failed", error: String(err) }));
      await reportWorkerCrash("vad", err);
    }
  },

  entry: async (ctx: JobContext) => {
    try {
      await ctx.connect();
    } catch (err) {
      await reportWorkerCrash("connect", err);
      throw err;
    }
    const participant = await ctx.waitForParticipant();
    const call = await resolveCallContext(participant.attributes ?? {});
    console.info(JSON.stringify({ service: "livekit", event: "call_started", callSid: call.callSid, sessionId: call.sessionId, clientId: call.clientId, agentId: call.agentId ?? null }));

    const [agentInfo] = await Promise.all([
      call.agentId ? getAgentWithTenantCached(supabase, call.agentId).catch(() => null) : Promise.resolve(null),
      acquireCallSlot(call.callSid, call.clientId).catch(() => null),
    ]);
    prewarmCallContext({ agentId: call.agentId, patientId: call.patientId, clientId: call.clientId });
    void supabase.from("call_logs").update({ sessionId: call.sessionId }).eq("id", call.callSid).then(() => undefined, () => undefined);

    const slotTimer = setInterval(() => void renewCallSlot(call.callSid).catch(() => false), CALL_SLOT_RENEW_EVERY_MS);
    slotTimer.unref?.();

    const bridge = new LivekitTurnBridge(call, { language: "en-IN" });
    // One TurnMarks per caller sentence: opened when the final transcript lands, closed on the first audio frame out.
    let marks: TurnMarks | null = null;

    const agent = voice.Agent.create({
      instructions: "", // the real system prompt is built inside handleTurn()
      llmNode: async function* (_c, chatCtx) {
        const transcript = lastUserText(chatCtx);
        if (!transcript) return;
        marks ??= new TurnMarks(Date.now(), 0);
        yield* bridge.reply(transcript, marks);
      },
      ttsNode: async function* (c, text, modelSettings) {
        const frames = await voice.Agent.default.ttsNode(c.agent, text, modelSettings);
        if (!frames) return;
        const turn = marks;
        for await (const frame of frames) {
          const first = turn?.firstAudio();
          if (first) {
            console.log(`[Latency] engine=livekit ${call.callSid}: think ${first.thinkMs ?? "-"}ms · STT→AUDIO ${first.sttToAudioMs}ms`);
            recordTurnLatency("livekit", first);
            void emitSessionEvent(call.sessionId, "latency", { ...first, engine: "livekit" } as unknown as Record<string, unknown>);
          }
          yield frame;
        }
        marks = null;
      },
    });

    const vad = ctx.proc.userData.vad as silero.VAD | undefined;
    const session = new voice.AgentSession({
      ...(vad ? { vad } : {}),
      llm: new VoxeraPlaceholderLLM(),
      stt: new deepgram.STT({ model: "nova-3", language: "multi" }),
      tts: new deepgram.TTS({ model: resolveVoiceModel(agentInfo?.voice_persona ?? undefined) }),
      turnHandling: {
        // Without Silero (it failed to load in prewarm), use Deepgram's end-of-speech events instead.
        turnDetection: vad ? "vad" : "stt",
        endpointing: { mode: "fixed", minDelay: MIN_ENDPOINTING_MS },
        // handleTurn() writes memory/history and can run tools; it must only run for turns the caller really finished.
        preemptiveGeneration: { enabled: false },
      },
    });

    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      if (ev.isFinal) marks = new TurnMarks(Date.now(), 0);
    });
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === "speaking") bridge.interrupt();
    });

    const closed = new Promise<void>((resolve) => session.on(voice.AgentSessionEventTypes.Close, () => resolve()));
    await session.start({ agent, room: ctx.room });

    const greeting = agentInfo?.greeting?.trim();
    if (greeting) {
      void announceGreeting({ sessionId: call.sessionId, userId: call.userId, clientId: call.clientId, text: greeting });
      session.say(greeting);
    }

    await closed;
    clearInterval(slotTimer);
    await releaseCallSlot(call.callSid, "livekit_closed").catch(() => false);
    console.info(JSON.stringify({ service: "livekit", event: "call_ended", callSid: call.callSid, sessionId: call.sessionId }));
  },
});

/**
 * Worker options sized for a small cloud box (a Vercel Daemon has 1 vCPU / 2 GiB). The SDK's production
 * defaults pre-start min(CPUs, 4) job processes, each compiling this TypeScript and loading the Silero
 * model, with only 10 s to finish: on 1 vCPU that times out or runs out of memory, and every call then
 * fails with "agent ended before it joined". One warm process with a 60 s start window fits.
 */
export const WORKER_RUNTIME_OPTIONS = {
  numIdleProcesses: 1,
  initializeProcessTimeout: 60_000,
} as const;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: LIVEKIT_AGENT_NAME, ...WORKER_RUNTIME_OPTIONS }));
}
