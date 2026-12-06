"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Radio, X, Phone, PhoneOff, ChevronDown, Database, ListTree, AlertTriangle, CheckCircle2, Mic, MicOff, Volume2, VolumeX, Activity, LineChart, Zap, Shuffle, ClipboardList } from "lucide-react";
import { getMicSupport, describeMicError } from "./micUtils";
import { useVoiceActivityDetection } from "./useVoiceActivityDetection";
import { AgentVoiceBall, type AgentVoiceBallHandle } from "./AgentVoiceBall";
import {
  EngineDiagnosticPanel,
  EmotionTimeline,
  type DiagnosticEmotionResult,
  type EmotionHistoryPoint,
} from "./EngineDashboard";

const TARGET_SAMPLE_RATE = 16000;
// ~100ms per WS frame at 16kHz — batches the AudioWorklet's 128-sample
// (2.7ms) render quanta into chunks actually useful for streaming STT.
const SEND_CHUNK_SAMPLES = 1600;
/**
 * Defaults to a same-origin WebSocket pointed at the deployed app's own
 * /api/test-agent/stream route (app/api/test-agent/stream/route.ts) —
 * works both on Vercel and for a plain `next dev`/self-hosted deployment.
 * NEXT_PUBLIC_REALTIME_WS_URL overrides this for local dev against the
 * standalone server.ts process (`npm run server` / `npm run dev:full`),
 * which has lower latency locally since it skips the Vercel Functions
 * WebSocket path entirely.
 */
function resolveRealtimeWsUrl(): string {
  if (process.env.NEXT_PUBLIC_REALTIME_WS_URL) return process.env.NEXT_PUBLIC_REALTIME_WS_URL;
  if (typeof window === "undefined") return "ws://localhost:3001";
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/test-agent/stream`;
}

type CallStatus = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

interface TestPatient {
  id: string;
  name: string;
  phone: string;
  condition: string | null;
  riskLevel: string;
  assignedAgentId: string | null;
}

interface Agent {
  id: string;
  name: string;
  description: string | null;
}

interface TurnPolicy {
  acknowledgeFirst: boolean;
  pace: string;
  allowUpsell: boolean;
  escalate: string;
  notes: string[];
}

interface MemorySnippet {
  id: string;
  summary: string;
  topic: string;
  emotion: string;
  importance: number;
  ts: number;
}

interface RetrievalExplanation {
  memoryId: string;
  reason: string;
  metrics: { similarity: number; importance: number; recency: number; retrievalFrequency: number; rawScore: number };
}

interface TurnMemory {
  write?: { tier: string; recordId?: string; merged?: boolean };
  retrieved?: {
    mtmIds: string[];
    ltmUserIds: string[];
    ltmClientIds: string[];
    mtmSnippets?: MemorySnippet[];
    ltmUserSnippets?: MemorySnippet[];
    ltmClientSnippets?: MemorySnippet[];
    /** Already computed server-side on every turn (lib/memory/retrieval.ts's
     * generateExplanation()) and already sent over the wire as part of
     * trace.retrieved — this was simply never rendered before. Keyed by
     * memory id, covers every tier (MTM/LTM_user/LTM_client) alike. */
    explanations?: Record<string, RetrievalExplanation>;
  };
}

interface TurnTimings {
  sttMs?: number;
  emotionMs: number;
  retrievalMs: number;
  llmMs: number;
  ttsMs?: number;
  totalMs: number;
}

/** Real per-turn latency, measured on the server (ms). firstWordMs is what the caller waits for. */
interface TurnLatency {
  listenMs: number;
  thinkMs?: number;
  voiceMs?: number;
  firstWordMs?: number;
  replyMs: number;
}

/** "0:12.345" — time since the call started, to the millisecond. */
function fmtCallTime(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const m = Math.floor(t / 60000);
  const sec = Math.floor((t % 60000) / 1000);
  return `${m}:${String(sec).padStart(2, "0")}.${String(t % 1000).padStart(3, "0")}`;
}
const fmtMs = (n: number | undefined) => (n === undefined ? "–" : `${Math.round(n).toLocaleString("en-US")} ms`);

interface TranscriptTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
  /** Milliseconds since the call started (for the timestamp shown on each message). */
  callMs?: number;
  latency?: TurnLatency;
  emotion?: string;
  diagnostics?: DiagnosticEmotionResult;
  cai?: { score: number; category: string };
  policy?: TurnPolicy;
  memory?: TurnMemory;
  timings?: TurnTimings;
  /** Which custom agent actually resolved server-side for this reply —
   * undefined when no agentId was requested, or a custom agent lookup
   * failed and it silently fell back to the demo agent. */
  resolvedAgent?: { id: string; name: string };
  llmModel?: string;
  usedLiveLlm?: boolean;
}

function downsampleTo16kMono(input: Float32Array, inputSampleRate: number): Int16Array {
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIndex = Math.floor(i * ratio);
    const sample = Math.max(-1, Math.min(1, input[srcIndex] ?? 0));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

/** RMS amplitude (0–1) of an analyser's current time-domain buffer. */
function readLevel(analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buf);
  let sumSq = 0;
  for (let i = 0; i < buf.length; i++) {
    const centered = (buf[i] - 128) / 128;
    sumSq += centered * centered;
  }
  return Math.min(1, Math.sqrt(sumSq / buf.length) * 4); // *4 — RMS of speech is quiet relative to full-scale
}

/** Makes two easy-to-misdiagnose failure modes visible instead of silent:
 * (1) a custom agent was selected for testing but the server-side lookup
 * didn't find it, so the turn silently fell back to the demo agent's
 * prompt — previously indistinguishable from the custom agent actually
 * being used; (2) every LLM provider failed and the reply is the generic,
 * agent-agnostic offline-fallback string, which looks identical to a
 * real "the agent isn't using my prompt" bug unless it's labeled as such. */
function AgentStatusBanner({
  turn,
  requestedAgentName,
}: {
  turn: TranscriptTurn;
  requestedAgentName: string | null;
}) {
  const rows: { tone: "ok" | "warn"; text: string }[] = [];

  if (requestedAgentName !== null) {
    if (turn.resolvedAgent) {
      rows.push({ tone: "ok", text: `Agent: ${turn.resolvedAgent.name}` });
    } else {
      rows.push({
        tone: "warn",
        text: `"${requestedAgentName}" wasn't found server-side — this reply used the demo agent's prompt instead.`,
      });
    }
  }

  if (turn.usedLiveLlm === false) {
    rows.push({
      tone: "warn",
      text: "No LLM provider responded (ZenMux/Groq/OpenAI all failed or are unset) — this is a generic canned reply, not generated from any agent's prompt.",
    });
  }

  if (rows.length === 0) return null;

  return (
    <div className="mb-2 flex flex-col gap-1.5">
      {rows.map((r, i) => (
        <div
          key={i}
          className={`flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[10.5px] leading-snug ${
            r.tone === "ok"
              ? "border-emerald-500/30 bg-emerald-500/[0.06] text-emerald-400"
              : "border-amber-500/30 bg-amber-500/[0.06] text-amber-400"
          }`}
        >
          {r.tone === "ok" ? (
            <CheckCircle2 className="w-3 h-3 mt-0.5 flex-none" />
          ) : (
            <AlertTriangle className="w-3 h-3 mt-0.5 flex-none" />
          )}
          <span>{r.text}</span>
        </div>
      ))}
    </div>
  );
}

/** Real per-stage wall-clock timing for one reply, as a proportional bar —
 * the "Live Engine Console" pipeline visual's stages made concrete instead
 * of decorative. sttMs approximates listening duration from audio length
 * (true STT compute time isn't cleanly measurable mid-stream), the rest are
 * exact measurements from the orchestrator and TTS call. */
function PipelineLatencyBar({ timings }: { timings: TurnTimings }) {
  const segments = [
    { key: "stt", label: "Listen", ms: timings.sttMs ?? 0, color: "bg-sky-400" },
    { key: "emotion", label: "Analyze", ms: timings.emotionMs, color: "bg-violet-400" },
    { key: "retrieval", label: "Memory", ms: timings.retrievalMs, color: "bg-fuchsia-400" },
    { key: "llm", label: "LLM", ms: timings.llmMs, color: "bg-amber-400" },
    { key: "tts", label: "Voice", ms: timings.ttsMs ?? 0, color: "bg-cyan-400" },
  ].filter((s) => s.ms > 0);
  const total = segments.reduce((s, seg) => s + seg.ms, 0) || 1;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex h-2 rounded-full overflow-hidden bg-[var(--console-surface)]">
        {segments.map((s) => (
          <div key={s.key} className={s.color} style={{ width: `${(s.ms / total) * 100}%` }} title={`${s.label}: ${s.ms}ms`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[9.5px] font-mono text-[var(--console-text-dim)]">
        {segments.map((s) => (
          <span key={s.key} className="flex items-center gap-1">
            <span className={`w-1.5 h-1.5 rounded-full ${s.color}`} /> {s.label} {s.ms}ms
          </span>
        ))}
        <span className="ml-auto text-[var(--console-text)] font-semibold">total {timings.totalMs}ms</span>
      </div>
    </div>
  );
}

/** Actual retrieved memory content grouped by tier — the evidence a judge
 * (or the LLM's own [MEM_ID] citations) can point at, not just a count. */
function MemoryRetrievalDetail({ retrieved }: { retrieved: NonNullable<TurnMemory["retrieved"]> }) {
  const groups: { key: string; label: string; ids: string[]; snippets?: MemorySnippet[] }[] = [
    { key: "mtm", label: "Recent (MTM)", ids: retrieved.mtmIds, snippets: retrieved.mtmSnippets },
    { key: "ltmUser", label: "Long-term (user)", ids: retrieved.ltmUserIds, snippets: retrieved.ltmUserSnippets },
    // "Client knowledge" is a count of retrieved CHUNKS/passages for this
    // one turn (topK, see CONFIG.retrieval.topK.ltmClient), not a count of
    // uploaded documents — a real source of confusion when a tenant has
    // exactly one document (its chunks all share the same [topic] tag, so
    // several passages from the SAME file can look like several different
    // "knowledge bases" at a glance). Labeled explicitly as passages below
    // to make that unambiguous.
    { key: "ltmClient", label: "Client knowledge — passages", ids: retrieved.ltmClientIds, snippets: retrieved.ltmClientSnippets },
  ];
  const total = groups.reduce((s, g) => s + g.ids.length, 0);
  if (total === 0) {
    return (
      <div className="text-[var(--console-text-dim)] mt-0.5">
        No memories retrieved for this reply — nothing in this session or long-term store matched yet.
      </div>
    );
  }
  return (
    <div className="mt-1 flex flex-col gap-2">
      {groups.map(
        (g) =>
          g.ids.length > 0 && (
            <div key={g.key}>
              <div className="text-[9px] font-mono uppercase tracking-widest text-[var(--console-text-dim)]">
                {g.label} ({g.ids.length})
              </div>
              {g.snippets && g.snippets.length > 0 ? (
                <ul className="mt-0.5 flex flex-col gap-1">
                  {g.snippets.slice(0, 3).map((s) => {
                    const explanation = retrieved.explanations?.[s.id];
                    return (
                      <li
                        key={s.id}
                        className="text-[var(--console-text)] text-[10.5px] leading-snug rounded-lg bg-[var(--console-surface-raised)] border border-[var(--console-border)] px-2 py-1.5"
                      >
                        <span className="font-mono text-[9px] text-[var(--console-text-dim)] uppercase mr-1">[{s.topic}]</span>
                        {s.summary}
                        {explanation && (
                          <div className="mt-1 pt-1 border-t border-[var(--console-border)] flex flex-col gap-0.5">
                            <span className="text-[9.5px] text-[var(--console-cyan)] italic">why: {explanation.reason}</span>
                            <span className="text-[8.5px] font-mono text-[var(--console-text-dim)]">
                              sim {(explanation.metrics.similarity * 100).toFixed(0)}% · imp {(explanation.metrics.importance * 100).toFixed(0)}% · recency {(explanation.metrics.recency * 100).toFixed(0)}%
                            </span>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="text-[10px] text-[var(--console-text-dim)] italic">snippet text unavailable</div>
              )}
            </div>
          )
      )}
    </div>
  );
}

/** Session-level rollup computed from turns already stored client-side —
 * turns "I had a conversation" into a measurable outcome: CAI trend,
 * how much escalation was needed, how memory grew. Updates live as the
 * call progresses, not just once it ends. */
function SessionScorecard({ turns }: { turns: TranscriptTurn[] }) {
  const assistantTurns = turns.filter((t) => t.role === "assistant");
  if (assistantTurns.length === 0) return null;

  const caiScores = assistantTurns.filter((t) => t.cai).map((t) => t.cai!.score);
  const caiFirst = caiScores[0];
  const caiLast = caiScores[caiScores.length - 1];
  const caiAvg = caiScores.length > 0 ? Math.round(caiScores.reduce((a, b) => a + b, 0) / caiScores.length) : null;
  const caiDelta = caiScores.length > 1 ? caiLast - caiFirst : 0;

  const escalatedTurns = assistantTurns.filter((t) => t.policy && t.policy.escalate !== "none");
  const highestEscalation = escalatedTurns.some((t) => t.policy?.escalate === "human")
    ? "human"
    : escalatedTurns.length > 0
      ? "tier2"
      : "none";

  const memoryWrites = assistantTurns.filter((t) => t.memory?.write?.recordId);
  const emotionCounts = new Map<string, number>();
  for (const t of assistantTurns) {
    if (!t.emotion) continue;
    emotionCounts.set(t.emotion, (emotionCounts.get(t.emotion) ?? 0) + 1);
  }
  const dominantEmotion = [...emotionCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

  const durationMs = turns.length > 1 ? turns[turns.length - 1].ts - turns[0].ts : 0;
  const durationLabel = durationMs > 0 ? `${Math.round(durationMs / 1000)}s` : "—";

  return (
    <div className="rounded-xl border border-[var(--console-border)] bg-[var(--console-surface)] p-3 grid grid-cols-2 gap-x-3 gap-y-2.5 text-[11px]">
      <ScorecardStat label="Turns" value={String(assistantTurns.length)} sub={durationLabel} />
      <ScorecardStat
        label="Avg CAI"
        value={caiAvg !== null ? String(caiAvg) : "—"}
        sub={caiDelta !== 0 ? (caiDelta > 0 ? `↑ +${caiDelta}` : `↓ ${caiDelta}`) : undefined}
        subColor={caiDelta > 0 ? "text-emerald-400" : caiDelta < 0 ? "text-red-400" : undefined}
      />
      <ScorecardStat
        label="Escalations"
        value={String(escalatedTurns.length)}
        sub={highestEscalation !== "none" ? `peak: ${highestEscalation}` : undefined}
        subColor={highestEscalation === "human" ? "text-red-400" : highestEscalation === "tier2" ? "text-amber-400" : undefined}
      />
      <ScorecardStat label="Memories written" value={String(memoryWrites.length)} />
      {dominantEmotion && (
        <div className="col-span-2 flex items-center gap-1.5 text-[10.5px] text-[var(--console-text-dim)] pt-0.5 border-t border-[var(--console-border)] mt-0.5">
          Dominant emotion this session:{" "}
          <span className="font-semibold text-[var(--console-text)] capitalize">{dominantEmotion}</span>
        </div>
      )}
    </div>
  );
}

function ScorecardStat({
  label,
  value,
  sub,
  subColor,
}: {
  label: string;
  value: string;
  sub?: string;
  subColor?: string;
}) {
  return (
    <div className="flex flex-col">
      <span className="text-[9px] font-mono uppercase tracking-widest text-[var(--console-text-dim)]">{label}</span>
      <span className="flex items-baseline gap-1.5">
        <span className="text-[16px] font-bold text-[var(--console-text)] leading-tight">{value}</span>
        {sub && <span className={`text-[9.5px] font-mono ${subColor ?? "text-[var(--console-text-dim)]"}`}>{sub}</span>}
      </span>
    </div>
  );
}

/** Milliseconds of a reply's scheduled audio chunks that have actually played by `now` (AudioContext seconds). */
function playedMsOf(chunks: { startAt: number; duration: number }[], now: number): number {
  let sec = 0;
  for (const c of chunks) sec += Math.min(Math.max(now - c.startAt, 0), c.duration);
  return Math.round(sec * 1000);
}

export function TestAgentDrawer() {
  const [open, setOpen] = useState(false);
  const [micSupported, setMicSupported] = useState(false);
  const [status, setStatus] = useState<CallStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [turns, setTurns] = useState<TranscriptTurn[]>([]);
  const [interim, setInterim] = useState("");
  // Transcript auto-scroll: follow new lines while the reader is at (or near)
  // the bottom; if they scroll up to re-read, leave them there and offer a
  // "Jump to latest" button instead of yanking the view away.
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const followTranscriptRef = useRef(true);
  const lastTranscriptScrollTopRef = useRef(0);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [emotionHistory, setEmotionHistory] = useState<EmotionHistoryPoint[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(""); // "" = demo agent
  // Roster patient the test call simulates — gives the agent that patient's
  // notes/history/appointments exactly like a real outbound call. "" = an
  // anonymous caller (booking tools then refuse, as they would on a real
  // call from an unknown number).
  const [patients, setPatients] = useState<TestPatient[]>([]);
  const [selectedPatientId, setSelectedPatientId] = useState<string>("");
  const [activeAgentName, setActiveAgentName] = useState<string | null>(null);
  const [showReasoning, setShowReasoning] = useState(true);
  /** Manual acoustic-engine calibration knob (-1..1, default 0) — see
   * lib/emotion/audio-emotion.ts's detectAudioEmotion() opts doc. */
  const [sensitivityBias, setSensitivityBiasState] = useState(0);
  // Which turn the analytics column is showing. Auto-advances to each new
  // reply as it arrives (the original "always show what just happened"
  // behavior); clicking an older bubble in the transcript pins it here so
  // it can be inspected, until the next new reply auto-advances again.
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  // Self-mute (mic) and speaker-mute (agent audio) toggles for testing —
  // independent of each other and of call state, so either can be flipped
  // mid-call.
  const [micMuted, setMicMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  // Which calling engine this test call uses: the built-in WebSocket pipeline, or the LiveKit Agents worker.
  const [engine, setEngine] = useState<"custom" | "livekit">("custom");
  const lkRoomRef = useRef<{ disconnect: () => unknown; localParticipant: { setMicrophoneEnabled: (on: boolean) => Promise<unknown> } } | null>(null);
  const lkAudioRef = useRef<HTMLAudioElement[]>([]);
  // Visible proof that TTS audio is arriving incrementally rather than as
  // one buffered blob — counts reply_audio_chunk messages for the
  // in-progress turn, reset at turn_start. Purely a UI confirmation signal;
  // doesn't affect playback.
  const [streamChunkCount, setStreamChunkCount] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const micAudioContextRef = useRef<AudioContext | null>(null);
  const captureNodeRef = useRef<AudioWorkletNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const playbackAudioContextRef = useRef<AudioContext | null>(null);
  const playbackGainRef = useRef<GainNode | null>(null);
  const playbackAnalyserRef = useRef<AnalyserNode | null>(null);
  // Streamed TTS playback: each reply_audio_chunk becomes its own
  // AudioBufferSourceNode, scheduled back-to-back (gapless) via this
  // cursor instead of waiting for one full buffered clip like the old
  // <audio src="data:..."> approach. Tracked so barge-in can stop every
  // node that's scheduled but hasn't finished playing yet.
  const scheduledSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const nextPlayTimeRef = useRef(0);
  // Where each chunk of the current reply was scheduled (AudioContext seconds), so the server can be told how much
  // the caller has actually HEARD — on barge-in it keeps only that part of the reply (lib/realtime/playback-ledger.ts).
  const playbackRef = useRef<{ turnId: string; chunks: { startAt: number; duration: number }[] } | null>(null);
  const orbRef = useRef<AgentVoiceBallHandle | null>(null);
  const rafRef = useRef<number | null>(null);
  const statusRef = useRef<CallStatus>("idle");
  // Audio chunks received for the in-progress turn: if a reply finishes with none (the speech service failed), the
  // screen must not stay on "thinking" forever.
  const audioThisTurnRef = useRef(0);
  const callStartAtRef = useRef(0);
  const latencyByTurnRef = useRef(new Map<string, TurnLatency>());
  const active = useRef(false);
  const vad = useVoiceActivityDetection();
  // AudioWorkletNode.process() fires once per 128-sample render quantum —
  // sending a WS frame per call (~2.7ms of audio, ~375 msg/s) is far too
  // fragmented for Deepgram. Buffer on the main thread and flush in
  // larger batches instead, same chunking pattern AcousticDemo.tsx uses.
  const captureBufferRef = useRef<Int16Array[]>([]);
  const captureBufferedSamplesRef = useRef(0);
  // Turn-latency bookkeeping for the streamed TTS path — see the
  // reply_audio_chunk handler below.
  const turnStartAtRef = useRef<number | null>(null);
  const firstChunkAtByTurnRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    setMicSupported(getMicSupport());
  }, []);

  // Fetch the list of real Agent Builder agents once the drawer is first
  // opened, so "test my own agent" doesn't require reloading the page.
  // Fails silently to an empty list (falls back to the demo agent) — most
  // commonly because Supabase isn't reachable in this environment, which
  // /api/agents already degrades gracefully for.
  useEffect(() => {
    if (!open || agents.length > 0) return;
    fetch("/api/agents")
      .then((r) => r.json())
      .then((data: { agents: Agent[] }) => setAgents(data.agents ?? []))
      .catch(() => {});
  }, [open, agents.length]);

  // Roster for the patient picker. Needs an admin session, so on the public
  // /demo page this just 401s and the picker stays hidden.
  useEffect(() => {
    if (!open || patients.length > 0) return;
    fetch("/api/admin/patients")
      .then((r) => (r.ok ? r.json() : { patients: [] }))
      .then((data: { patients?: TestPatient[] }) => setPatients(data.patients ?? []))
      .catch(() => {});
  }, [open, patients.length]);

  // Picking an agent preselects a patient assigned to it, so the common
  // "test this agent calling its own patient" case is one click.
  useEffect(() => {
    if (!selectedAgentId) return;
    const mine = patients.find((p) => p.assignedAgentId === selectedAgentId);
    setSelectedPatientId((cur) => (cur && patients.find((p) => p.id === cur)?.assignedAgentId === selectedAgentId ? cur : mine?.id ?? cur));
  }, [selectedAgentId, patients]);

  // Deep-link support: /demo?agentId=<id> (used by the "Test this agent"
  // button in /admin/agents) pre-selects that agent and opens the drawer
  // automatically. TestAgentDrawer is mounted once in the root layout
  // (app/layout.tsx) and never unmounts across client-side navigation, so
  // reading the URL only on mount would silently go stale the moment any
  // future entry point navigates to a new ?agentId= without a full page
  // reload — today's one entry point (admin/agents's "Talk to Agent" link)
  // happens to use target="_blank", which sidesteps that by always forcing
  // a fresh mount, but that's incidental to how that link is styled, not a
  // guarantee about how agent-selection deep links work. Re-reading on
  // `popstate` too (back/forward navigation) means this keeps working if
  // that ever changes, instead of silently locking onto whichever agent
  // happened to be selected on this tab's very first load.
  useEffect(() => {
    const applyAgentIdFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const agentId = params.get("agentId");
      if (agentId) {
        setSelectedAgentId(agentId);
        setOpen(true);
      }
    };
    applyAgentIdFromUrl();
    window.addEventListener("popstate", applyAgentIdFromUrl);
    return () => window.removeEventListener("popstate", applyAgentIdFromUrl);
  }, []);

  // Lets other pages (e.g. the /demo mode switcher's "Live Call" CTA) open
  // this single site-wide drawer instance without prop-drilling or context.
  useEffect(() => {
    const openHandler = () => setOpen(true);
    window.addEventListener("voxera:open-test-drawer", openHandler);
    return () => window.removeEventListener("voxera:open-test-drawer", openHandler);
  }, []);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  // One persistent AudioContext for streamed TTS playback — each reply
  // clause arrives as its own raw PCM chunk (reply_audio_chunk) and gets
  // scheduled as an AudioBufferSourceNode straight into this graph
  // (analyser for the level meter, gain for mute) rather than going through
  // an <audio> element, which can only play one complete, fully-buffered
  // clip at a time and can't do gapless incremental playback of arriving
  // chunks.
  useEffect(() => {
    if (playbackAudioContextRef.current) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const gain = ctx.createGain();
    analyser.connect(gain);
    gain.connect(ctx.destination);
    playbackAudioContextRef.current = ctx;
    playbackAnalyserRef.current = analyser;
    playbackGainRef.current = gain;
  }, [open]);

  // Toggling mid-call disables/re-enables the live mic track directly —
  // a disabled MediaStreamTrack outputs silence to every consumer (the
  // capture worklet that streams audio to Deepgram, the level meter, VAD)
  // without needing to touch any of that plumbing individually.
  useEffect(() => {
    streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !micMuted; });
    void lkRoomRef.current?.localParticipant.setMicrophoneEnabled(!micMuted).catch(() => {});
  }, [micMuted]);

  // Zeroing the shared gain node silences output immediately, including
  // whatever's mid-playback, and applies to every future scheduled chunk
  // automatically — no need to touch each AudioBufferSourceNode individually.
  useEffect(() => {
    if (playbackGainRef.current) playbackGainRef.current.gain.value = speakerMuted ? 0 : 1;
    lkAudioRef.current.forEach((a) => { a.muted = speakerMuted; });
  }, [speakerMuted]);

  // Stops every currently-scheduled/playing reply audio chunk and resets
  // the gapless-scheduling cursor — used on barge-in (the caller starts
  // talking over the agent) and on call end.
  const stopScheduledAudio = useCallback(() => {
    playbackRef.current = null;
    for (const node of scheduledSourcesRef.current) {
      try {
        node.stop();
      } catch {
        // may have already finished naturally
      }
    }
    scheduledSourcesRef.current = [];
    nextPlayTimeRef.current = playbackAudioContextRef.current?.currentTime ?? 0;
  }, []);

  const stopLevelLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    orbRef.current?.setLevel(0);
  }, []);

  const startLevelLoop = useCallback(() => {
    const micBuf = new Uint8Array(256);
    const playbackBuf = new Uint8Array(256);
    const tick = () => {
      const analyser = statusRef.current === "speaking" ? playbackAnalyserRef.current : micAnalyserRef.current;
      const buf = statusRef.current === "speaking" ? playbackBuf : micBuf;
      const level = analyser ? readLevel(analyser, buf) : 0;
      orbRef.current?.setLevel(level);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  const endCall = useCallback(() => {
    active.current = false;
    stopLevelLoop();
    stopScheduledAudio();
    vad.destroy();
    captureNodeRef.current?.port.close();
    captureNodeRef.current?.disconnect();
    micSourceRef.current?.disconnect();
    micAnalyserRef.current?.disconnect();
    micAudioContextRef.current?.close().catch(() => {});
    streamRef.current?.getTracks().forEach((t) => t.stop());
    wsRef.current?.close();
    void lkRoomRef.current?.disconnect();
    lkRoomRef.current = null;
    lkAudioRef.current.forEach((a) => a.remove());
    lkAudioRef.current = [];
    captureNodeRef.current = null;
    micSourceRef.current = null;
    micAnalyserRef.current = null;
    micAudioContextRef.current = null;
    streamRef.current = null;
    wsRef.current = null;
    captureBufferRef.current = [];
    captureBufferedSamplesRef.current = 0;
    turnStartAtRef.current = null;
    firstChunkAtByTurnRef.current.clear();
    setStatus("idle");
    setInterim("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopLevelLoop, stopScheduledAudio]);

  useEffect(() => () => endCall(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const bargeIn = useCallback(() => {
    if (statusRef.current !== "speaking") return;
    const pb = playbackRef.current;
    const playedMs = pb ? playedMsOf(pb.chunks, playbackAudioContextRef.current?.currentTime ?? 0) : undefined;
    stopScheduledAudio();
    wsRef.current?.send(JSON.stringify({ type: "barge_in", turnId: pb?.turnId, playedMs }));
    setStatus("listening");
  }, [stopScheduledAudio]);

  const setSensitivityBias = useCallback((value: number) => {
    setSensitivityBiasState(value);
    wsRef.current?.send(JSON.stringify({ type: "set_sensitivity_bias", value }));
  }, []);

  const scrollTranscriptToBottom = useCallback((smooth = false) => {
    const el = transcriptRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    lastTranscriptScrollTopRef.current = Math.max(0, el.scrollHeight - el.clientHeight);
    followTranscriptRef.current = true;
    setShowJumpToLatest(false);
  }, []);

  const onTranscriptScroll = useCallback(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    // Only an upward scroll means the reader wants to re-read. Scroll events
    // arrive a frame late, after more lines may already have been added, so
    // "not at the bottom" alone would also catch our own auto-scroll.
    const movedUp = el.scrollTop < lastTranscriptScrollTopRef.current - 2;
    lastTranscriptScrollTopRef.current = el.scrollTop;
    if (atBottom) {
      followTranscriptRef.current = true;
      setShowJumpToLatest(false);
    } else if (movedUp) {
      followTranscriptRef.current = false;
      setShowJumpToLatest(true);
    }
  }, []);

  // New turn, a growing agent reply, the live "you're saying…" line or an
  // error: keep the newest line in view.
  useEffect(() => {
    if (followTranscriptRef.current) scrollTranscriptToBottom();
    else setShowJumpToLatest(true);
  }, [turns, interim, error, scrollTranscriptToBottom]);

  // Same test call, but the audio, turn-taking and speech run on LiveKit; replies still come from handleTurn().
  const startLivekitCall = useCallback(async () => {
    followTranscriptRef.current = true;
    setError(null);
    callStartAtRef.current = Date.now();
    setStatus("connecting");
    setTurns([]);
    setEmotionHistory([]);
    setSelectedTurnId(null);
    const selectedAgent = agents.find((a) => a.id === selectedAgentId);
    setActiveAgentName(selectedAgent?.name ?? null);
    try {
      const res = await fetch("/api/livekit/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: selectedAgentId || undefined, patientId: selectedPatientId || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw new Error("Sign in to VOXERA to use the LiveKit engine.");
      if (!res.ok) throw new Error(data.error || "Could not start the LiveKit call.");
      const { Room, RoomEvent, Track } = await import("livekit-client");
      const room = new Room();
      lkRoomRef.current = room;
      room.on(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind !== Track.Kind.Audio) return;
        const el = track.attach() as HTMLAudioElement;
        el.muted = speakerMuted;
        document.body.appendChild(el);
        lkAudioRef.current.push(el);
      });
      room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        setStatus((cur) => (cur === "connecting" || cur === "error" || cur === "idle" ? cur : speakers.some((sp) => !sp.isLocal) ? "speaking" : "listening"));
      });
      room.on(RoomEvent.TranscriptionReceived, (segments, participant) => {
        const role = participant?.isLocal ? "user" : "assistant";
        setTurns((prev) => {
          const next = [...prev];
          for (const seg of segments) {
            const id = `lk-${seg.id}`;
            const i = next.findIndex((t) => t.id === id);
            if (i >= 0) next[i] = { ...next[i], text: seg.text };
            else next.push({ id, role, text: seg.text, ts: Date.now(), callMs: Date.now() - callStartAtRef.current });
          }
          return next;
        });
      });
      room.on(RoomEvent.Disconnected, () => { if (lkRoomRef.current === room) { lkRoomRef.current = null; setStatus("idle"); } });
      await room.connect(data.url, data.token);
      await room.localParticipant.setMicrophoneEnabled(!micMuted);
      setStatus("listening");
      // The agent worker joins the room within a second or two; if it never does, say so instead of sitting silent.
      setTimeout(() => {
        if (lkRoomRef.current === room && room.remoteParticipants.size === 0) {
          setError("The LiveKit agent did not join. Check that the agent worker (npm run livekit:agent) is running and uses the same LiveKit project.");
          setStatus("error");
          void room.disconnect();
          lkRoomRef.current = null;
        }
      }, 15000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the LiveKit call.");
      setStatus("error");
      void lkRoomRef.current?.disconnect();
      lkRoomRef.current = null;
    }
  }, [agents, selectedAgentId, selectedPatientId, micMuted, speakerMuted]);

  const startCall = useCallback(async () => {
    if (engine === "livekit") return startLivekitCall();
    followTranscriptRef.current = true;
    setError(null);
    callStartAtRef.current = Date.now();
    if (!getMicSupport()) {
      setMicSupported(false);
      setError("Microphone requires HTTPS (or localhost) and a browser that supports getUserMedia.");
      return;
    }

    setStatus("connecting");
    setTurns([]);
    setEmotionHistory([]);
    setSelectedTurnId(null);

    try {
      // Explicit (not just relying on browser defaults) — echoCancellation
      // is what keeps the agent's own TTS playback, bleeding back in
      // through the mic off the speakers, from being picked up as if the
      // caller were talking. See useVoiceActivityDetection.ts's threshold
      // comment for the other half of this same fix.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = stream;
      // Respect a mute toggled before the call started — disabling the
      // track makes it output silence to every consumer (worklet, level
      // meter, VAD) with no extra plumbing needed elsewhere.
      stream.getAudioTracks().forEach((t) => { t.enabled = !micMuted; });

      const selectedAgent = agents.find((a) => a.id === selectedAgentId);
      const effectiveAgentId = selectedAgent?.id ?? (selectedAgentId || undefined);
      const wsBaseUrl = resolveRealtimeWsUrl();
      const wsParams = new URLSearchParams();
      if (effectiveAgentId) wsParams.set("agentId", effectiveAgentId);
      if (selectedPatientId) wsParams.set("patientId", selectedPatientId);
      const wsQuery = wsParams.toString();
      const wsUrl = wsQuery ? `${wsBaseUrl}?${wsQuery}` : wsBaseUrl;
      setActiveAgentName(selectedAgent?.name ?? null);

      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        active.current = true;
        if (sensitivityBias !== 0) {
          ws.send(JSON.stringify({ type: "set_sensitivity_bias", value: sensitivityBias }));
        }
      };

      ws.onerror = () => {
        setError(`Couldn't reach the realtime voice server at ${wsBaseUrl}. Start the app with npm run dev (plain next dev can't accept WebSocket calls).`);
        setStatus("error");
        endCall();
      };

      ws.onclose = () => {
        if (active.current) {
          setError("Realtime connection closed unexpectedly.");
          setStatus("error");
        }
        active.current = false;
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          switch (msg.type) {
            case "system":
              setStatus("listening");
              break;
            case "transcript_interim":
              setInterim(msg.text);
              break;
            case "transcript_final":
              setInterim("");
              setTurns((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", text: msg.text, ts: Date.now(), callMs: Date.now() - callStartAtRef.current }]);
              break;
            case "turn_start":
              audioThisTurnRef.current = 0;
              setStatus("thinking");
              turnStartAtRef.current = Date.now();
              setStreamChunkCount(0);
              break;
            case "reply_text": {
              // If this reply ends up with no audio at all, return to listening instead of hanging on "thinking".
              setTimeout(() => {
                if (active.current && audioThisTurnRef.current === 0 && statusRef.current === "thinking") setStatus("listening");
              }, 6000);
              const emotion = msg.trace?.emotion?.current;
              const diagnostics: DiagnosticEmotionResult | undefined = msg.trace?.emotionDiagnostics;
              const turnId: string = msg.turnId ?? `a-${Date.now()}`;
              // Streamed audio chunks for this turn typically arrive BEFORE
              // reply_text (clauses are spoken as the LLM generates them,
              // reply_text only lands once the whole turn is done) — pull
              // whatever "time to first audio" was already recorded for
              // this turnId in by the reply_audio_chunk handler below,
              // rather than waiting for a later message to merge it in.
              const firstChunkAt = firstChunkAtByTurnRef.current.get(turnId);
              const ttsMs = firstChunkAt && turnStartAtRef.current ? firstChunkAt - turnStartAtRef.current : undefined;
              setTurns((prev) => [
                ...prev,
                {
                  id: turnId,
                  role: "assistant",
                  text: msg.text,
                  ts: Date.now(),
                  callMs: Date.now() - callStartAtRef.current,
                  latency: latencyByTurnRef.current.get(turnId) ?? msg.latency,
                  emotion: emotion?.label,
                  diagnostics,
                  cai: msg.trace?.cai ? { score: msg.trace.cai.score, category: msg.trace.cai.category } : undefined,
                  policy: msg.trace?.policy,
                  memory: { write: msg.trace?.memoryWrite, retrieved: msg.trace?.retrieved },
                  timings: ttsMs !== undefined && msg.trace?.timings ? { ...msg.trace.timings, ttsMs } : msg.trace?.timings,
                  resolvedAgent: msg.trace?.agent,
                  llmModel: msg.trace?.llmModel,
                  usedLiveLlm: msg.trace?.usedLiveLlm,
                },
              ]);
              setSelectedTurnId(turnId);
              if (emotion) {
                setEmotionHistory((h) => [...h.slice(-59), { ts: Date.now(), label: emotion.label, intensity: emotion.intensity }]);
              }
              break;
            }
            case "reply_audio_chunk": {
              const ctx = playbackAudioContextRef.current;
              const analyser = playbackAnalyserRef.current;
              if (!ctx || !analyser) break;

              if (msg.turnId && !firstChunkAtByTurnRef.current.has(msg.turnId)) {
                firstChunkAtByTurnRef.current.set(msg.turnId, Date.now());
              }

              audioThisTurnRef.current++;
              setStatus("speaking");
              setStreamChunkCount((n) => n + 1);
              void ctx.resume().catch(() => {});

              // Decode base64 linear16 PCM -> Float32 samples in [-1, 1],
              // then schedule as its own node, gapless-appended after
              // whatever's already queued (nextPlayTimeRef), instead of
              // waiting for a complete buffered clip like the old
              // <audio src="data:..."> approach — this is what actually
              // lets the caller start hearing clause 1 while later clauses
              // are still being generated.
              const bytes = Uint8Array.from(atob(msg.audio), (c) => c.charCodeAt(0));
              const sampleCount = bytes.length / 2;
              const float32 = new Float32Array(sampleCount);
              const view = new DataView(bytes.buffer);
              for (let i = 0; i < sampleCount; i++) {
                float32[i] = view.getInt16(i * 2, true) / 32768;
              }

              const sampleRate = typeof msg.sampleRate === "number" ? msg.sampleRate : 24000;
              const buffer = ctx.createBuffer(1, sampleCount, sampleRate);
              buffer.copyToChannel(float32, 0);

              const source = ctx.createBufferSource();
              source.buffer = buffer;
              source.connect(analyser);

              // Jitter buffer: when a reply STARTS (or playback ran dry between chunks) begin 100 ms in the future
              // instead of "now". Starting at currentTime meant the first chunk could be late for its own slot, so
              // the first word crackled or was clipped. A 5 ms fade-in removes the click at the very start.
              const startingFresh = nextPlayTimeRef.current <= ctx.currentTime + 0.005;
              if (startingFresh) {
                const fade = Math.min(sampleCount, Math.round(sampleRate * 0.005));
                const ch = buffer.getChannelData(0);
                for (let i = 0; i < fade; i++) ch[i] *= i / fade;
              }
              const startAt = Math.max(ctx.currentTime + (startingFresh ? 0.1 : 0), nextPlayTimeRef.current);
              source.start(startAt);
              nextPlayTimeRef.current = startAt + buffer.duration;

              scheduledSourcesRef.current.push(source);
              const turnId: string | undefined = msg.turnId;
              if (turnId) {
                if (playbackRef.current?.turnId !== turnId) playbackRef.current = { turnId, chunks: [] };
                playbackRef.current.chunks.push({ startAt, duration: buffer.duration });
              }
              source.onended = () => {
                scheduledSourcesRef.current = scheduledSourcesRef.current.filter((n) => n !== source);
                // Tell the server how far this reply has played (not after a barge-in: that already reported it).
                const pb = playbackRef.current;
                if (pb && pb.turnId === turnId) {
                  wsRef.current?.send(JSON.stringify({ type: "playback", turnId, playedMs: playedMsOf(pb.chunks, ctx.currentTime) }));
                }
                // Only the last node still playing flips status back —
                // if others are still scheduled/queued, stay "speaking".
                if (active.current && scheduledSourcesRef.current.length === 0) {
                  setStatus("listening");
                }
              };
              break;
            }
            case "latency": {
              // First audio just left the server: the numbers for this turn are final. The reply's text bubble may not
              // exist yet (audio often beats reply_text), so keep them for when it does.
              latencyByTurnRef.current.set(msg.turnId, msg.latency);
              setTurns((prev) => prev.map((t) => (t.id === msg.turnId ? { ...t, latency: msg.latency } : t)));
              break;
            }
            case "tts_error": {
              // The speech service could not voice a sentence (it retried first). The text is on screen.
              if (active.current && scheduledSourcesRef.current.length === 0) setStatus("listening");
              setError("The voice service had a hiccup, so part of that reply wasn't spoken — it's shown on screen.");
              setTimeout(() => setError((cur) => (cur && cur.startsWith("The voice service had a hiccup") ? null : cur)), 7000);
              break;
            }
            case "turn_end":
              break;
            case "error":
              setError(msg.message);
              break;
          }
        } catch {
          // ignore malformed frames
        }
      };

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioContext = new AudioCtx();
      micAudioContextRef.current = audioContext;

      const source = audioContext.createMediaStreamSource(stream);
      micSourceRef.current = source;

      const micAnalyser = audioContext.createAnalyser();
      micAnalyser.fftSize = 256;
      source.connect(micAnalyser);
      micAnalyserRef.current = micAnalyser;

      // AudioWorkletNode, not the deprecated ScriptProcessorNode — this
      // context is shared with VAD below, and mixing the legacy
      // ScriptProcessor and modern AudioWorklet subsystems on one context
      // is what caused "Failed to construct AudioWorkletNode: No execution
      // context available" previously. One consistent capture path avoids
      // it, and also avoids the separate failure mode of two independent
      // AudioContexts each opening their own MediaStreamAudioSourceNode on
      // the same mic stream (unreliable across browsers — one can end up
      // silently receiving silence instead of live audio).
      await audioContext.audioWorklet.addModule("/audio-worklets/pcm-capture-processor.js");
      const captureNode = new AudioWorkletNode(audioContext, "pcm-capture-processor");
      captureNodeRef.current = captureNode;
      captureBufferRef.current = [];
      captureBufferedSamplesRef.current = 0;
      captureNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (!active.current || ws.readyState !== WebSocket.OPEN) return;
        const downsampled = downsampleTo16kMono(event.data, audioContext.sampleRate);
        captureBufferRef.current.push(downsampled);
        captureBufferedSamplesRef.current += downsampled.length;
        if (captureBufferedSamplesRef.current < SEND_CHUNK_SAMPLES) return;

        const chunks = captureBufferRef.current;
        captureBufferRef.current = [];
        captureBufferedSamplesRef.current = 0;
        const merged = new Int16Array(chunks.reduce((sum, c) => sum + c.length, 0));
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.length;
        }
        ws.send(merged.buffer);
      };
      source.connect(captureNode);
      const silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      captureNode.connect(silentGain);
      silentGain.connect(audioContext.destination);

      startLevelLoop();

      await vad.start(
        { onSpeechStart: bargeIn },
        { stream, audioContext }
      );
    } catch (e) {
      setError(describeMicError(e));
      setStatus("error");
      endCall();
    }
  }, [endCall, startLevelLoop, vad, bargeIn, agents, selectedAgentId, selectedPatientId, sensitivityBias, micMuted, engine, startLivekitCall]);

  const isLive = status !== "idle" && status !== "error";

  const assistantTurnsWithDiagnostics = useMemo(
    () => turns.filter((t) => t.role === "assistant" && t.diagnostics),
    [turns]
  );
  const latestAssistantTurn = assistantTurnsWithDiagnostics[assistantTurnsWithDiagnostics.length - 1];
  // The analytics panel shows whichever turn is selected — by default the
  // latest one (auto-advances as replies arrive), or an older turn the user
  // clicked in the transcript to scrub back and inspect its reasoning.
  const selectedTurn = useMemo(
    () => assistantTurnsWithDiagnostics.find((t) => t.id === selectedTurnId) ?? latestAssistantTurn,
    [assistantTurnsWithDiagnostics, selectedTurnId, latestAssistantTurn]
  );
  const isViewingLatest = !selectedTurn || selectedTurn.id === latestAssistantTurn?.id;

  // Dark-instrument-panel reads right on the black admin dashboard but
  // would clash with the light marketing site this same floating widget
  // also appears on — so it only inverts to dark on /admin routes, reusing
  // the exact same --console-* overrides the admin shell defines.
  const pathname = usePathname();
  const adminDark = pathname?.startsWith("/admin") ? "voxera-admin-dark" : "";

  return (
    <>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-label={open ? "Close agent test panel" : "Talk to the agent"}
        className={`${adminDark} fixed bottom-6 right-6 z-[110] flex items-center gap-2.5 pl-4 pr-5 py-3.5 rounded-full bg-[var(--console-bg)] border border-[var(--console-border-active)] text-[var(--console-text)] shadow-lg hover:shadow-xl transition-shadow`}
      >
        {open ? <X className="w-4 h-4" /> : <Radio className="w-4 h-4 text-[var(--console-violet)]" />}
        <span className="text-[13px] font-semibold">{open ? "Close" : "Talk to the agent"}</span>
        {!open && <span className="w-1.5 h-1.5 rounded-full bg-[var(--console-cyan)] animate-pulse" />}
      </button>

      <div
        className={`${adminDark} fixed inset-y-0 right-0 z-[105] w-full sm:w-[820px] xl:w-[960px] max-w-full voxera-console border-l border-[var(--console-border)] shadow-[-20px_0_60px_-15px_rgba(10,12,20,0.6)] transition-transform duration-300 ease-out flex flex-col ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        {/* Pinned top bar — orb, status, call control. Compact and horizontal
            so it never eats into the conversation/analytics split below. */}
        <div className="flex-none border-b border-[var(--console-border)] px-5 py-3.5 flex items-center gap-4">
          <AgentVoiceBall ref={orbRef} size={56} active={status === "listening" || status === "speaking"} />

          <div className="min-w-0">
            <div className="text-[12px] font-bold text-[var(--console-text)] leading-tight">Live Test Call</div>
            <div className="text-[10px] font-mono uppercase tracking-widest text-[var(--console-text-dim)] flex items-center gap-1.5">
              {status === "idle" && "Ready"}
              {status === "connecting" && "Connecting…"}
              {status === "listening" && "Listening"}
              {status === "thinking" && "Thinking…"}
              {status === "speaking" && "Speaking"}
              {status === "error" && "Error"}
              {status === "speaking" && streamChunkCount > 0 && (
                <span
                  title="Confirms TTS audio is arriving as a live stream of small chunks, not one buffered blob"
                  className="normal-case tracking-normal text-[var(--console-cyan)] flex items-center gap-1"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--console-cyan)] animate-pulse" />
                  streaming · {streamChunkCount}
                </span>
              )}
            </div>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() => setMicMuted((m) => !m)}
              title={micMuted ? "Unmute your microphone" : "Mute your microphone"}
              aria-pressed={micMuted}
              className={`flex-none flex items-center justify-center w-9 h-9 rounded-xl border transition-all ${
                micMuted
                  ? "bg-red-500/15 border-red-500/40 text-red-400"
                  : "bg-[var(--console-surface-raised)] border-[var(--console-border)] text-[var(--console-text-dim)] hover:text-[var(--console-text)]"
              }`}
            >
              {micMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setSpeakerMuted((m) => !m)}
              title={speakerMuted ? "Unmute the agent's voice" : "Mute the agent's voice"}
              aria-pressed={speakerMuted}
              className={`flex-none flex items-center justify-center w-9 h-9 rounded-xl border transition-all ${
                speakerMuted
                  ? "bg-red-500/15 border-red-500/40 text-red-400"
                  : "bg-[var(--console-surface-raised)] border-[var(--console-border)] text-[var(--console-text-dim)] hover:text-[var(--console-text)]"
              }`}
            >
              {speakerMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
            <button
              onClick={isLive ? endCall : startCall}
              disabled={!micSupported && !isLive}
              title={!micSupported ? "Microphone requires HTTPS (or localhost) and a supported browser" : undefined}
              className={`flex-none flex items-center gap-2 px-5 py-2 rounded-xl text-[13px] font-semibold transition-all ${
                isLive
                  ? "bg-red-500 text-white shadow-[0_0_15px_rgba(239,68,68,0.5)] hover:bg-red-600"
                  : "bg-[var(--console-violet)] text-[#0A0C14] hover:brightness-110"
              } disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {isLive ? <PhoneOff className="w-4 h-4" /> : <Phone className="w-4 h-4" />}
              {isLive ? "End Call" : "Start Call"}
            </button>
          </div>
        </div>

        {/* Agent selector — pick which custom Agent Builder agent's actual
            prompt, persona, and knowledge base to test against, instead of
            always the hardcoded demo agent. Locked once a call starts. */}
        <div className="flex-none border-b border-[var(--console-border)] px-5 py-2 flex items-center gap-2 text-[11px]">
          <span className="font-mono uppercase tracking-widest text-[var(--console-text-dim)] flex-none">Testing:</span>
          {!isLive && (
            <div className="flex-none flex rounded-lg border border-[var(--console-border)] overflow-hidden" role="group" aria-label="Calling engine">
              {(["custom", "livekit"] as const).map((e) => (
                <button
                  key={e}
                  type="button"
                  onClick={() => setEngine(e)}
                  aria-pressed={engine === e}
                  className={`px-2 py-1 text-[11px] font-semibold ${engine === e ? "bg-[var(--console-violet)] text-[#0A0C14]" : "text-[var(--console-text-dim)] hover:text-[var(--console-text)]"}`}
                >
                  {e === "custom" ? "Built-in" : "LiveKit"}
                </button>
              ))}
            </div>
          )}
          {isLive ? (
            <span className="font-semibold text-[var(--console-text)]">
              {activeAgentName ?? "Demo agent"}
              {selectedPatientId && patients.find((p) => p.id === selectedPatientId) ? ` → ${patients.find((p) => p.id === selectedPatientId)!.name}` : ""}
            </span>
          ) : (
            <div className="relative flex-1 min-w-0 max-w-[280px]">
              <select
                value={selectedAgentId}
                onChange={(e) => setSelectedAgentId(e.target.value)}
                className="w-full appearance-none bg-[var(--console-surface-raised)] border border-[var(--console-border)] rounded-lg px-2.5 py-1 pr-6 text-[11px] font-semibold text-[var(--console-text)] focus:outline-none focus:border-[var(--console-border-active)]"
              >
                <option value="">Demo agent</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id} className="bg-[var(--console-surface)] text-[var(--console-text)]">
                    {a.name}
                  </option>
                ))}
              </select>
              <ChevronDown className="w-3 h-3 absolute right-1.5 top-1/2 -translate-y-1/2 pointer-events-none text-[var(--console-text-dim)]" />
            </div>
          )}
          {!isLive && patients.length > 0 && (
            <>
              <span className="font-mono uppercase tracking-widest text-[var(--console-text-dim)] flex-none">Calling:</span>
              <div className="relative flex-1 min-w-0 max-w-[280px]">
                <select
                  value={selectedPatientId}
                  onChange={(e) => setSelectedPatientId(e.target.value)}
                  className="w-full appearance-none bg-[var(--console-surface-raised)] border border-[var(--console-border)] rounded-lg px-2.5 py-1 pr-6 text-[11px] font-semibold text-[var(--console-text)] focus:outline-none focus:border-[var(--console-border-active)]"
                >
                  <option value="">Unknown caller (no patient)</option>
                  {patients.map((p) => (
                    <option key={p.id} value={p.id} className="bg-[var(--console-surface)] text-[var(--console-text)]">
                      {p.name}{p.condition ? ` · ${p.condition}` : ""} · {p.riskLevel}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-3 h-3 absolute right-1.5 top-1/2 -translate-y-1/2 pointer-events-none text-[var(--console-text-dim)]" />
              </div>
            </>
          )}
          {agents.length === 0 && (
            <span className="text-[var(--console-text-dim)]">(no custom agents found — testing the demo agent)</span>
          )}
        </div>

        {/* Split body: analytics update on the left the instant new data
            arrives, conversation keeps flowing independently on the right —
            neither one waits on or pushes around the other. */}
        <div className="flex-1 flex flex-col sm:flex-row min-h-0">
          {/* LEFT — live analytics for whichever turn is selected */}
          <div className="sm:w-[360px] flex-none min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-4 border-b sm:border-b-0 sm:border-r border-[var(--console-border)]">
            <div>
              <div className="flex items-center justify-between mb-2">
                <div className="voxera-console-label flex items-center gap-1.5 text-[10px] font-bold">
                  <Activity className="h-3 w-3" />
                  {isViewingLatest ? "Live Analytics" : "Reasoning Trace"}{" "}
                  {status === "thinking" && isViewingLatest && (
                    <span className="text-[var(--console-cyan)] normal-case">· updating…</span>
                  )}
                </div>
                {!isViewingLatest && (
                  <button
                    onClick={() => setSelectedTurnId(latestAssistantTurn?.id ?? null)}
                    className="text-[9.5px] font-mono uppercase tracking-wide text-[var(--console-violet)] hover:brightness-125 px-2 py-0.5 rounded-full border border-[var(--console-violet)]/30 bg-[var(--console-violet)]/10 flex-none"
                  >
                    ↳ Jump to latest
                  </button>
                )}
              </div>
              {selectedTurn && (activeAgentName !== null || selectedTurn.usedLiveLlm === false) && (
                <AgentStatusBanner turn={selectedTurn} requestedAgentName={activeAgentName} />
              )}
              {selectedTurn?.diagnostics ? (
                <>
                  <EngineDiagnosticPanel diagnostics={selectedTurn.diagnostics} compact />
                  {selectedTurn.cai && (
                    <div className="mt-2 text-[10px] font-mono text-[var(--console-text-dim)]">
                      CAI {selectedTurn.cai.score}/100 · {selectedTurn.cai.category}
                    </div>
                  )}
                </>
              ) : (
                <div className="rounded-xl border border-dashed border-[var(--console-border)] p-4 text-center text-[11.5px] text-[var(--console-text-dim)]">
                  Engine breakdown for each reply appears here the instant it's ready.
                </div>
              )}
            </div>

            {selectedTurn?.timings && (
              <div>
                <div className="voxera-console-label text-[9px] mb-1.5">Pipeline Latency — this reply</div>
                <PipelineLatencyBar timings={selectedTurn.timings} />
              </div>
            )}

            {(selectedTurn?.policy || selectedTurn?.memory) && (
              <div>
                <button
                  onClick={() => setShowReasoning((s) => !s)}
                  className="w-full flex items-center justify-between voxera-console-label text-[9px] mb-1.5"
                >
                  <span className="flex items-center gap-1.5">
                    <ListTree className="w-3 h-3" /> Source of Truth — why this reply
                  </span>
                  <ChevronDown className={`w-3 h-3 transition-transform ${showReasoning ? "rotate-180" : ""}`} />
                </button>
                {showReasoning && (
                  <div className="rounded-xl border border-[var(--console-border)] bg-[var(--console-surface)] p-3 flex flex-col gap-3 text-[11px]">
                    {selectedTurn.policy && (
                      <div>
                        <div className="text-[9px] font-mono uppercase tracking-widest text-[var(--console-text-dim)] mb-1">Policy applied</div>
                        <div className="text-[var(--console-text)]">
                          Pace: <span className="font-semibold capitalize">{selectedTurn.policy.pace}</span>
                          {selectedTurn.policy.acknowledgeFirst && " · acknowledge-first"}
                          {!selectedTurn.policy.allowUpsell && " · no upsell"}
                          {selectedTurn.policy.escalate !== "none" && (
                            <span className="text-amber-400"> · escalate: {selectedTurn.policy.escalate}</span>
                          )}
                        </div>
                        {selectedTurn.policy.notes.length > 0 && (
                          <ul className="mt-1 list-disc list-inside text-[var(--console-text-dim)]">
                            {selectedTurn.policy.notes.map((n, i) => <li key={i}>{n}</li>)}
                          </ul>
                        )}
                      </div>
                    )}
                    {selectedTurn.memory && (
                      <div>
                        <div className="text-[9px] font-mono uppercase tracking-widest text-[var(--console-text-dim)] mb-1 flex items-center gap-1.5">
                          <Database className="w-3 h-3" /> Memory
                        </div>
                        {selectedTurn.memory.write && (
                          <div className="text-[var(--console-text)]">
                            Wrote to <span className="font-semibold">{selectedTurn.memory.write.tier}</span>
                            {selectedTurn.memory.write.merged && " (merged with existing memory)"}
                          </div>
                        )}
                        {selectedTurn.memory.retrieved && (
                          <MemoryRetrievalDetail retrieved={selectedTurn.memory.retrieved} />
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div>
              <div className="voxera-console-label mb-1.5 flex items-center gap-1.5 text-[9px]">
                <LineChart className="h-3 w-3" /> Session Trajectory
              </div>
              <EmotionTimeline history={emotionHistory} />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <div
                  className="voxera-console-label text-[9px]"
                  title="Acoustic-heuristic engines tend to over-read ambiguous/quiet audio as negative. This nudges the Acoustic engine's label scoring toward positive or negative labels before it picks a winner — it does not affect the Lexicon or Local ONNX text engines."
                >
                  Acoustic Sensitivity Calibration
                </div>
                <span className="text-[10.5px] font-mono text-[var(--console-cyan)]">
                  {sensitivityBias === 0 ? "Off" : sensitivityBias > 0 ? `+${sensitivityBias.toFixed(1)} positive` : `${sensitivityBias.toFixed(1)} negative`}
                </span>
              </div>
              <div className="flex items-center gap-2.5">
                <span className="text-[9px] font-mono uppercase tracking-wide text-[var(--console-text-dim)] flex-none">− Neg</span>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.1}
                  value={sensitivityBias}
                  onChange={(e) => setSensitivityBias(parseFloat(e.target.value))}
                  className="w-full accent-[var(--console-cyan)] cursor-pointer"
                  aria-label="Acoustic sensitivity calibration"
                />
                <span className="text-[9px] font-mono uppercase tracking-wide text-[var(--console-text-dim)] flex-none">Pos +</span>
              </div>
            </div>

            {turns.length > 0 && (
              <div>
                <div className="voxera-console-label mb-1.5 flex items-center gap-1.5 text-[9px]">
                  <ClipboardList className="h-3 w-3" /> Session Summary
                </div>
                <SessionScorecard turns={turns} />
              </div>
            )}
          </div>

          {/* RIGHT — continuous conversation */}
          <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
          <div ref={transcriptRef} onScroll={onTranscriptScroll} className="flex-1 min-w-0 min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-3">
            {turns.length === 0 && !interim ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-7 px-6 py-10 text-center">
                <AgentVoiceBall size={80} active={false} />

                <div>
                  <h3 className="text-[16px] font-bold text-[var(--console-text)]">Ready when you are</h3>
                  <p className="mt-1.5 max-w-sm text-[12.5px] leading-relaxed text-[var(--console-text-dim)]">
                    Speak naturally — talk over the agent any time to interrupt it, just like a real
                    conversation. Everything it hears, decides, and says shows up on the left, live.
                  </p>
                </div>

                <div className="grid w-full max-w-sm grid-cols-1 gap-2 text-left">
                  {[
                    { icon: Zap, text: "Real-time barge-in — interrupt it mid-sentence" },
                    { icon: Activity, text: "Engine diagnostics for every single reply" },
                    { icon: Shuffle, text: "Test the demo agent or any of your own" },
                  ].map((f) => (
                    <div
                      key={f.text}
                      className="flex items-center gap-2.5 rounded-xl border border-[var(--console-border)] bg-[var(--console-surface)] px-3 py-2.5"
                    >
                      <f.icon className="h-3.5 w-3.5 flex-none text-[var(--console-cyan)]" />
                      <span className="text-[11.5px] text-[var(--console-text)]">{f.text}</span>
                    </div>
                  ))}
                </div>

                <button
                  onClick={startCall}
                  disabled={!micSupported}
                  title={!micSupported ? "Microphone requires HTTPS (or localhost) and a supported browser" : undefined}
                  className="flex items-center gap-2 rounded-xl bg-[var(--console-violet)] px-6 py-2.5 text-[13px] font-semibold text-[#0A0C14] transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Phone className="h-4 w-4" /> Start Call
                </button>
              </div>
            ) : (
              <>
                {turns.map((t) => {
                  const inspectable = t.role === "assistant" && !!t.diagnostics;
                  const isSelected = inspectable && selectedTurn?.id === t.id && !isViewingLatest;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={inspectable ? () => setSelectedTurnId(t.id) : undefined}
                      className={`max-w-[85%] text-left rounded-2xl px-4 py-2.5 text-[13px] leading-snug flex flex-col gap-1 transition-colors ${
                        t.role === "user"
                          ? "self-end bg-[var(--console-violet)]/20 text-[var(--console-text)] cursor-default"
                          : `self-start bg-[var(--console-surface-raised)] border text-[var(--console-text)] ${
                              isSelected
                                ? "border-[var(--console-violet)]/60 shadow-[0_0_0_1px_rgba(167,139,250,0.3)]"
                                : "border-[var(--console-border)]"
                            } ${inspectable ? "cursor-pointer hover:border-[var(--console-violet)]/40" : "cursor-default"}`
                      }`}
                    >
                      {t.callMs !== undefined && (
                        <span className="text-[9.5px] font-mono tracking-wide text-[var(--console-text-dim)]">+{fmtCallTime(t.callMs)}</span>
                      )}
                      {t.text}
                      {t.role === "assistant" && t.latency && (
                        <span
                          title="Measured on the server: listen = you stopped talking → transcript; think = transcript → first sentence from the model; voice = first sentence → first audio; first word = you stopped talking → first audio"
                          className={`text-[9.5px] font-mono tracking-wide ${(t.latency.firstWordMs ?? 0) > 2000 ? "text-amber-300" : "text-emerald-300"}`}
                        >
                          ⏱ first word {fmtMs(t.latency.firstWordMs)} · listen {fmtMs(t.latency.listenMs)} · think {fmtMs(t.latency.thinkMs)} · voice {fmtMs(t.latency.voiceMs)}
                        </span>
                      )}
                      {t.role === "assistant" && t.emotion && (
                        <span className="text-[9px] font-mono uppercase tracking-widest text-[var(--console-text-dim)] flex items-center gap-1">
                          responded to: {t.emotion}
                          {inspectable && <span className="normal-case">· click to inspect reasoning</span>}
                        </span>
                      )}
                    </button>
                  );
                })}
                {interim && (
                  <div className="self-end max-w-[85%] rounded-2xl px-4 py-2.5 text-[13px] leading-snug italic text-[var(--console-text-dim)] bg-[var(--console-violet)]/[0.08] border border-dashed border-[var(--console-violet)]/30">
                    {interim}
                  </div>
                )}
              </>
            )}

            {error && (
              <div className="rounded-xl bg-red-950/40 border border-red-900/60 text-[12.5px] text-red-300 px-4 py-3">
                {error}
              </div>
            )}
          </div>
          {showJumpToLatest && (turns.length > 0 || interim) && (
            <button
              type="button"
              onClick={() => scrollTranscriptToBottom(true)}
              className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full border border-[var(--console-border)] bg-[var(--console-surface-raised)] px-3.5 py-1.5 text-[11.5px] font-semibold text-[var(--console-text)] shadow-lg hover:border-[var(--console-violet)]/50"
            >
              ↓ Jump to latest
            </button>
          )}
          </div>
        </div>
      </div>

      {open && (
        <div
          className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-md transition-opacity duration-300"
          onClick={() => setOpen(false)}
          aria-hidden="true"
        />
      )}
    </>
  );
}
