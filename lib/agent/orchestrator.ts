import { nanoid } from "nanoid";
import { CONFIG } from "../config";
import { buildEmotionContext } from "../emotion/context";
import { detectTextEmotion, fuseEmotion } from "../emotion/detect";
import { detectAudioEmotion } from "../emotion/audio-emotion";
import { detectAudioEmotionWav2Vec2 } from "../emotion/local-audio-detect";
import { classifyConfidence } from "../emotion/confidence";
import { classifyEmotionLLM } from "../emotion/llm-emotion";
import { HF_VAD_MAP } from "../emotion/emotion-label-map";
import { importanceScore, novelty, policyFlag, taskCriticality } from "../emotion/importance";
import { calculateCAI, type CAIResult } from "../emotion/cai";
import { runDiagnosticEmotion, type DiagnosticEmotionResult } from "../emotion/emotion-debug";
import { resolvePersonaLock, type PersonaLockResult } from "../emotion/persona-lock";
import { logSessionEvent, makeEvent } from "../logging/session-logger";
import { emitSessionEvent } from "../realtime/emitter";
import { supabase as supabaseService } from "../db/supabase";
import { getLearningContext } from "../learning";
import { buildBookingContext } from "./booking-context";
import { getAgentWithTenantCached } from "../db/agent-cache";
import { getPatientCallContextCached, getCarePlanContextCached } from "../db/agent-cache";
import { raiseCallAlert } from "../db/alerts";
import { alertPriority } from "./alert-priority";
import { resolveCallLanguage } from "./call-language";
import type { RequestedLanguage } from "./language-request";
import { retrieve, topScore } from "../memory/retrieval";
import { stm } from "../memory/stm";
import { vectorStore } from "../memory/store";
import { writeMemory } from "../memory/writer";
import type { Utterance, EmotionSignal, EmotionLabel, AcousticFeatures, PolicyDirectives } from "../types";
import { embed } from "../util/embed";
import { getInlineKnowledgeBase } from "../knowledge/inline";
import { buildLLMContext, HANDOFF_OFFER_RE } from "./context";
import { parseGnaniPersona } from "../tts/gnani-voices";
import { guardOutput, guardBeforeLLM, guardOpeningClause, cleanClause, guardTrailingClause, type GuardResult } from "./guard";
import { guardInput, type InputGuardResult } from "./input-guard";
import { generateReply } from "./llm";
import { BOOKING_HINT } from "./booking-intent";
import { actionsContext, unannounceSince } from "./background-actions";
import { decidePolicy } from "./policy";


/**
 * Starts the per-call database lookups the FIRST turn would otherwise wait for (patient context, care plan, learning
 * context, inline knowledge base, booking block). The call's start event knows agentId/patientId seconds before the
 * caller's first reply, and each lookup is cached for 30 s, so by the time the first turn runs they are all cache hits.
 * Live-measured before this: the first turn spent ~3.6 s "thinking" (the later turns ~1 s) on these cold reads.
 * Fire-and-forget: every failure is swallowed, the turn does its own lookup as before.
 */
export function prewarmCallContext(input: { agentId?: string; patientId?: string; clientId: string }): void {
  void (async () => {
    const agent = input.agentId ? await getAgentWithTenantCached(supabaseService, input.agentId).catch(() => null) : null;
    const clientId = agent ? agent.tenant_auth_user_id : input.clientId;
    await Promise.allSettled([
      input.patientId ? getPatientCallContextCached(supabaseService, input.patientId) : undefined,
      input.patientId ? getCarePlanContextCached(supabaseService, clientId, input.patientId) : undefined,
      getLearningContext({ clientId, agentId: agent?.id ?? null, patientId: input.patientId }),
      getInlineKnowledgeBase(clientId),
      agent?.tenant_id ? buildBookingContext(supabaseService, agent.tenant_id, agent.enabledTools ?? []) : undefined,
    ]);
  })().catch(() => undefined);
}

export interface TurnInput {
  sessionId: string;
  userId: string;
  clientId: string;
  transcript: string;
  sttConfidence?: number;
  audioEmotion?: EmotionSignal | null;
  /** Issue #14: Acoustic features extracted from the caller's PCM audio for this turn. */
  acousticFeatures?: AcousticFeatures;
  /** Issue #14: Number of barge-in interruptions detected during this turn. */
  bargeInCount?: number;
  /** Per-call override for CONFIG.emotion.diagnosticMode — lets callers (e.g. the demo UI) opt into the full engine breakdown without changing the global production default. */
  diagnostics?: boolean;
  /** Manual acoustic-engine calibration knob (-1..1, default 0) — see
   * detectAudioEmotion()'s opts doc in lib/emotion/audio-emotion.ts.
   * Positive nudges scoring toward positive/calm labels, negative toward
   * negative labels. Lets a judge/operator counteract the acoustic engine's
   * documented tendency to over-read ambiguous audio as negative. */
  sensitivityBias?: number;
  /** Raw mono PCM at 16kHz (as Float32 samples in [-1, 1]) for the wav2vec2
   * acoustic ML diagnostic engine (see lib/emotion/local-audio-detect.ts).
   * Server-only (not part of the JSON /api/turn schema — Buffer/Float32Array
   * isn't a sane wire format there); server.ts's browser-mic capture is
   * already 16kHz, so no resampling is needed for that path. Telephony
   * audio is 8kHz mulaw natively and doesn't populate this. */
  rawAudioPcm16k?: Float32Array;
  /** Agent Builder (lib/db/agents.ts) agent id. When present, its owning
   * tenant's clientId overrides the plain `clientId` field above (so
   * retrieval/knowledge scoping follows the agent, not a separately-passed
   * value), and its system_prompt is layered into the LLM system prompt. */
  agentId?: string;
  /** Roster patient (lib/db/patients.ts) being called — only ever set on an
   * outbound call placed from the Patients page. When present, that
   * patient's `notes` are layered into the LLM system prompt as a "PATIENT
   * CONTEXT" block (lib/agent/context.ts), additive alongside the agent's
   * own system_prompt, never overriding CORE RULES/grounding. */
  patientId?: string;
  /** The caller's phone number, as captured by the telephony layer
   * (lib/telephony/stream-handler.ts). Threaded through to
   * dispatchToolCall (lib/agent/tools.ts) so an appointment tool can
   * verify which patient it's talking to on a real inbound call (where
   * patientId above is unset) before writing anything — see
   * resolveVerifiedPatient's doc there. Not set for text-only callers
   * (e.g. /api/turn, admin "try-call") since there's no real phone number. */
  callerNumber?: string;
  /** Resolved speech language for this call (lib/speech/resolve.ts) — e.g.
   * "en-IN", "hi-IN", "hi-en". Drives which emotion-detection model
   * detectTextEmotion() uses (lib/emotion/detect.ts); unset/English leaves
   * the existing engine untouched. */
  language?: string;
  /** Pinned caller language (lib/agent/language-request.ts) — see buildLLMContext. */
  languageLock?: RequestedLanguage;
}

/** Lightweight, judge-readable view of a MemoryRecord — enough to show WHY a
 * memory was retrieved without shipping the full record (embedding vector,
 * etc.) over the wire. */
export interface MemorySnippet {
  id: string;
  summary: string;
  topic: string;
  emotion: string;
  importance: number;
  ts: number;
}

export interface TurnTrace {
  utterance: Utterance;
  emotion: ReturnType<typeof buildEmotionContext>;
  importance: number;
  memoryWrite: Awaited<ReturnType<typeof writeMemory>>;
  retrieved: {
    mtmIds: string[];
    ltmUserIds: string[];
    ltmClientIds: string[];
    scores: { id: string; score: number }[];
    explanations?: Record<string, any>;
    timeline?: any[];
    /** Actual retrieved memory content, not just IDs/counts — the evidence a
     * judge (or the LLM itself, via citations) can point at directly. */
    mtmSnippets?: MemorySnippet[];
    ltmUserSnippets?: MemorySnippet[];
    ltmClientSnippets?: MemorySnippet[];
  };
  policy: ReturnType<typeof decidePolicy>;
  guardReasons: string[];
  llmModel: string;
  usedLiveLlm: boolean;
  cai?: CAIResult;
  inputGuardResult?: InputGuardResult;
  acousticFeatures?: AcousticFeatures;
  /** Present only when CONFIG.emotion.diagnosticMode is on — full HF/Lexicon/Local ONNX/Acoustic comparison. */
  emotionDiagnostics?: DiagnosticEmotionResult;
  /** Present when this turn was routed through a custom Agent Builder agent
   * (TurnInput.agentId resolved successfully) — lets the UI show which
   * agent actually generated the reply, and lets the TTS call site (server.ts,
   * stream-handler.ts) synthesize with the agent's own chosen voice instead
   * of silently falling back to the global default. */
  agent?: { id: string; name: string; voicePersona?: string | null };
  /** Persona-hysteresis result for this turn (lib/emotion/persona-lock.ts)
   * — which label actually shaped the reply's tone, whether that's a fresh
   * commit this turn, and how far into a pending direction-shift streak the
   * session currently is. Exposed for the UI/debugging, mirroring how
   * emotionDiagnostics surfaces the raw engine breakdown. */
  personaLock?: PersonaLockResult;
  /** Wall-clock ms spent in each server-side stage of this turn — real
   * measurements, not estimates, wired into the Live Engine Console's
   * pipeline visual. sttMs/ttsMs are filled in by server.ts for realtime
   * calls; text-only callers (e.g. /api/turn) only get the stages they hit. */
  timings?: {
    sttMs?: number;
    emotionMs: number;
    retrievalMs: number;
    llmMs: number;
    ttsMs?: number;
    totalMs: number;
  };
}

export interface TurnOutput {
  reply: string;
  trace: TurnTrace;
}

export interface HandleTurnOpts {
  /** When provided, the reply is streamed clause-by-clause as soon as each
   * one is ready (and safety-guarded — see lib/agent/guard.ts's clause-safe
   * helpers) instead of only becoming available once the whole turn
   * resolves. This is what lets a telephony caller start hearing a reply
   * while the LLM is still generating the rest of it. Omit entirely for the
   * original all-at-once behavior (used by /api/turn, admin "try-call",
   * and existing callers that don't need streaming). */
  onReplyChunk?: (clause: string) => void;
  /** Cancels the in-flight LLM generation (used for barge-in). Only
   * meaningful together with onReplyChunk. */
  abortSignal?: AbortSignal;
  /** Fires once — as soon as this turn's emotion label and policy
   * directives are resolved, well before the LLM call even starts — so a
   * streaming caller can compute TTS prosody params (lib/emotion/tts-
   * params.ts's getEmotionTTSParams) up front and apply them to each
   * clause as it streams in, instead of only finding out the emotion/
   * policy once the whole turn (and all its audio) is already done. */
  onEmotionResolved?: (emotion: EmotionLabel, policy: PolicyDirectives) => void;
  /** Speculative turn: resolves true when the call handler confirms the caller really finished with exactly this
   * sentence, false when it is discarded. Until then nothing is written anywhere (see the top of handleTurn) and
   * tools that act on the world wait; the reply itself streams through onReplyChunk for the handler to hold. */
  commitGate?: Promise<boolean>;
  /** When true, this call never awaits the diagnostics engine breakdown
   * before returning — handleTurn() resolves the instant the reply/guard
   * work is done, full stop, regardless of how long the (capped but still
   * real) diagnostics computation takes. The returned trace.emotionDiagnostics
   * is always undefined in this mode; the live dashboard still gets the
   * data (usually within ~1-2 turns, never gating the caller's own turn-
   * taking) via the "emotion_diagnostic" SSE emit already fired
   * independently as soon as the background computation finishes — that
   * emit does not depend on this return path at all. For real phone calls
   * specifically: diagnostics must never be able to delay when the system
   * marks itself ready for the caller's next sentence, which awaiting it
   * here would risk on a slow (up to ~1.5s worst-case) run. The browser
   * demo path (server.ts) deliberately does NOT set this — its own test
   * drawer UI reads emotionDiagnostics synchronously off this same return
   * value and isn't talking to a real caller under real turn-taking
   * pressure. */
  deferDiagnostics?: boolean;
}

/** Feelings worth a human look even when the keyword policy didn't escalate. */
const ALERT_LABELS: ReadonlySet<EmotionLabel> = new Set(["distress", "pain", "fear", "anger"]);
const alertedEmotions = new Set<string>();

export async function handleTurn(input: TurnInput, opts?: HandleTurnOpts): Promise<TurnOutput> {
  const turnStart = Date.now();
  const ts = turnStart;
  const sttConf = input.sttConfidence ?? 1;

  // Speculative turn (lib/realtime/speculative-turn.ts): the reply is prepared while the caller may still be
  // finishing their sentence. Nothing may leave a trace until the call handler confirms the turn — every write
  // below (history, logs, live events, alerts, memory, persona state, tools) waits for the gate and is dropped if
  // the turn is discarded. Without a gate, everything runs straight away as before.
  const gate = opts?.commitGate;
  let gateOpen = !gate;
  void gate?.then((ok) => { gateOpen = ok; });
  const effect = (fn: () => unknown): void => {
    if (!gate) { void fn(); return; }
    void gate.then((ok) => { if (ok) void fn(); });
  };
  const confirmed = async (): Promise<void> => {
    if (gate && !(await gate)) throw new DOMException("Speculative turn discarded", "AbortError");
  };
  const logEvent = (event: Parameters<typeof logSessionEvent>[0]): Promise<void> => { effect(() => logSessionEvent(event)); return Promise.resolve(); };
  const emitEvent = (...a: Parameters<typeof emitSessionEvent>): Promise<void> => {
    // Live "typing" deltas from a turn that isn't confirmed yet are simply not shown.
    if (a[1] === "transcript_delta" && !gateOpen) return Promise.resolve();
    effect(() => emitSessionEvent(...a));
    return Promise.resolve();
  };
  const raiseAlert = (...a: Parameters<typeof raiseCallAlert>): Promise<void> => { effect(() => raiseCallAlert(...a)); return Promise.resolve(); };

  // Resolve a custom Agent Builder agent before anything else keys off
  // clientId — the agent's owning tenant becomes the effective clientId for
  // knowledge/memory scoping, and its system_prompt flows into the LLM
  // context below. Falls back silently to the plain clientId/DEMO agent on
  // any lookup failure (unknown id, Supabase unreachable) rather than
  // failing the turn.
  //
  // Kicked off here but NOT awaited yet — this is a Supabase round trip that
  // doesn't depend on (or get depended on by) detectTextEmotion/embed below,
  // so it runs concurrently with them instead of serializing in front of
  // them. Only actually awaited once its result (the resolved clientId) is
  // needed, further down.
  const agentInfoPromise = input.agentId
    ? getAgentWithTenantCached(supabaseService, input.agentId).catch((err) => {
        console.warn("[Orchestrator] Failed to resolve agentId, using default clientId:", err);
        return null;
      })
    : Promise.resolve(null);
  // Patient lookup doesn't depend on (or get depended on by) the clientId
  // resolution above — patientId is looked up directly, unscoped (same
  // "trusted infrastructure caller" reasoning as getAgentWithTenant's own
  // unscoped read) — safe to resolve in the same Promise.all below.
  const patientInfoPromise = input.patientId
    ? getPatientCallContextCached(supabaseService, input.patientId).catch((err) => {
        console.warn("[Orchestrator] Failed to resolve patientId:", err);
        return undefined;
      })
    : Promise.resolve(undefined);
  let customInstructions: string | undefined;
  let resolvedAgent: { id: string; name: string; voicePersona?: string | null; enabledTools?: string[]; tenantId?: string } | undefined;
  function applyAgentInfo(agentInfo: Awaited<typeof agentInfoPromise>) {
    if (agentInfo) {
      input.clientId = agentInfo.tenant_auth_user_id;
      customInstructions = agentInfo.system_prompt ?? undefined;
      resolvedAgent = { id: agentInfo.id, name: agentInfo.name, voicePersona: agentInfo.voice_persona, enabledTools: agentInfo.enabledTools, tenantId: agentInfo.tenant_id };
    }
  }

  // ── Issue #14: Pre-LLM Input Guard ─────────────────────────────────────
  // Synchronous (no I/O) — safe to run before agent resolution finishes.
  const inputGuard = guardInput(input.transcript);
  if (!inputGuard.safe) {
    // Blocked-input logging must still land under the resolved tenant's
    // clientId (not whatever raw clientId was passed in), same as before
    // this function was reordered for concurrency — so await agent
    // resolution here specifically, on this rare path only.
    applyAgentInfo(await agentInfoPromise);
    const evBase = { sessionId: input.sessionId, userId: input.userId, clientId: input.clientId };
    console.warn(
      `[Orchestrator] Input guard BLOCKED (score=${inputGuard.threatScore.toFixed(2)}, ` +
      `patterns=[${inputGuard.patterns.join(", ")}]): "${input.transcript.slice(0, 80)}..."`
    );

    void logEvent(makeEvent(evBase, "input_guard", {
      safe: false,
      threatScore: inputGuard.threatScore,
      patterns: inputGuard.patterns,
    }));

    await confirmed();
    const deflection = inputGuard.deflection ?? "I'm sorry, could you rephrase that?";
    const agentTurn: Utterance = {
      id: nanoid(8),
      role: "agent",
      text: deflection,
      ts: Date.now(),
    };
    await stm.push(input.sessionId, agentTurn, input.clientId);

    return {
      reply: deflection,
      trace: {
        utterance: { id: nanoid(8), role: "user", text: input.transcript, sttConfidence: sttConf, ts },
        emotion: { current: { label: "neutral", intensity: 0, confidence: 0.5, vad: { v: 0, a: 0, d: 0 }, source: "text", at: ts }, trajectory: { slope_v: 0, slope_a: 0, window: 0 }, zDeviation: 0, flags: { repeated_frustration: false, increasing_distress: false, affect_oscillation: false, chronic_negativity: false }, baseline: { v: 0, a: 0, d: 0, sigma_v: 0.3, sigma_a: 0.3, sigma_d: 0.3 } },
        importance: 0,
        memoryWrite: { tier: "STM" as const, recordId: "", merged: false },
        retrieved: { mtmIds: [], ltmUserIds: [], ltmClientIds: [], scores: [] },
        policy: { acknowledgeFirst: false, pace: "normal" as const, allowUpsell: false, escalate: "none" as const, notes: ["Input blocked by guardrail"] },
        guardReasons: ["input_guard_blocked"],
        llmModel: "none",
        usedLiveLlm: false,
        inputGuardResult: inputGuard,
      },
    };
  }

  const wantsDiagnostics = input.diagnostics ?? CONFIG.emotion.diagnosticMode;

  // The trained voice model reads tone far better than the hand-written rule (which called a worried patient
  // "excited"). Started now so it overlaps the text/embedding work below, then waited for only up to the budget; past
  // that, or when there is no raw audio (phone calls defer it to keep turn-taking fast), the hand-written rule is used.
  const trainedVoicePromise: Promise<EmotionSignal | null> =
    input.rawAudioPcm16k && !opts?.deferDiagnostics
      ? Promise.race([
          detectAudioEmotionWav2Vec2(input.rawAudioPcm16k).then((r) => r.signal).catch((): null => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), CONFIG.emotion.liveAudioMlBudgetMs)),
        ])
      : Promise.resolve(null);

  // ── Issue #14: Acoustic Emotion Analysis ────────────────────────────────
  // detectTextEmotion() now runs Local ONNX as part of its own production
  // routing (Local ONNX > HF > Lexicon — see detect.ts), so its result is
  // already available on textEmoResult.localOnnx for the diagnostics
  // breakdown below — no need for a second, separate Local ONNX call here.
  //
  // detectTextEmotion() and embed() both only depend on input.transcript —
  // neither needs the resolved clientId — so they run concurrently with the
  // still-in-flight agentInfoPromise instead of waiting behind it. This is
  // the join point: whichever of the three is slowest determines how long
  // this section takes, instead of the sum of all three.
  // Emotion latency (objective: < 300ms per turn) is measured per stage and
  // logged with the turn's emotion event — text detection runs alongside
  // other work here, so its own start-to-finish time is what counts.
  const emotionStartedAt = performance.now();
  let textEmotionMs = 0;
  // Small-model, 16-class, any-language read of the words. Runs alongside
  // everything below and is only awaited AFTER the reply — it never delays
  // the first spoken word. Resolves to null on timeout/quota errors.
  const modelEmotionPromise: Promise<EmotionLabel | null> = classifyEmotionLLM(input.transcript, {
    clientId: input.clientId,
  });
  // The inline knowledge base only needs the resolved tenant, so it starts the
  // instant the agent lookup returns — overlapping the emotion model and the
  // embedding — instead of being awaited serially after all of them.
  // MUST use the agent's resolved clientId (see the long note at its use
  // site below about the demo-tenant KB leaking into a real agent).
  const inlineKbPromise = agentInfoPromise.then((resolved) =>
    getInlineKnowledgeBase(resolved ? resolved.tenant_auth_user_id : input.clientId).catch((): string | null => null),
  );
  const learningPromise: Promise<string | undefined> = agentInfoPromise
    .then((resolved) =>
      getLearningContext({
        clientId: resolved ? resolved.tenant_auth_user_id : input.clientId,
        agentId: resolved?.id ?? null,
        patientId: input.patientId,
      }),
    )
    .catch((): undefined => undefined);
  // Last call's pain, prescribed medicines and approved doctor instructions: same shape as the learning lookup
  // (starts once the agent's tenant is known, capped below so it can never stall a live turn).
  const carePlanPromise: Promise<string | undefined> = input.patientId
    ? agentInfoPromise
        .then((resolved) => getCarePlanContextCached(supabaseService, resolved ? resolved.tenant_auth_user_id : input.clientId, input.patientId!))
        .catch((): undefined => undefined)
    : Promise.resolve(undefined);
  const [agentInfo, textEmoResult, queryEmbedding, patientContext] = await Promise.all([
    agentInfoPromise,
    detectTextEmotion(input.transcript, { language: input.language }).then((result) => {
      textEmotionMs = performance.now() - emotionStartedAt;
      return result;
    }),
    // null = the embedding model is unavailable: retrieval runs degraded
    // (no vector memory; an inlined knowledge base still works) instead of
    // failing the turn or searching with meaningless vectors.
    embed(input.transcript, { isQuery: true }).catch((): number[] | null => null),
    patientInfoPromise,
  ]);
  const retrievalDegraded = queryEmbedding === null;
  applyAgentInfo(agentInfo);
  const evBase = { sessionId: input.sessionId, userId: input.userId, clientId: input.clientId };

  // MUST run after applyAgentInfo() above — input.clientId only becomes the
  // resolved tenant's clientId once that call has mutated it. A prior
  // version of this call sat inside the Promise.all before applyAgentInfo(),
  // capturing input.clientId's PRE-resolution value (the caller-supplied/
  // default clientId, e.g. the demo tenant's "acme-telecom" when the
  // frontend passes only agentId in the WS URL and no explicit clientId).
  // That meant a small, unrelated tenant's own KB (if one existed and was
  // small enough to inline) got spliced into CLIENT instead of the actual
  // resolved agent's — live-reproduced: the demo tenant's 6-chunk generic
  // escalation/brand-voice KB overrode a real agent's real knowledge base,
  // and the model, with no real facts to work from, fabricated a plausible-
  // sounding but entirely made-up answer instead of using the caller's data.
  const inlineKb = await inlineKbPromise;

  const textEmo = textEmoResult.primary;
  const audioStartedAt = performance.now();
  const heuristicAudio = input.acousticFeatures
    ? detectAudioEmotion(input.acousticFeatures, { sensitivityBias: input.sensitivityBias })
    : (input.audioEmotion ?? null);
  const trainedVoice = await trainedVoicePromise;
  const audioEmo = trainedVoice ?? heuristicAudio;
  const fused = fuseEmotion(textEmo, audioEmo);
  const emotionLatencyMs = {
    text: Math.round(textEmotionMs),
    audioAndFusion: Math.round(performance.now() - audioStartedAt),
    total: Math.round(textEmotionMs + (performance.now() - audioStartedAt)),
  };

  const userTurn: Utterance = {
    id: nanoid(8),
    role: "user",
    text: input.transcript,
    sttConfidence: sttConf,
    emotion: fused,
    ts,
  };
  // The history write and the three vector searches don't depend on each
  // other; only stm.get() below needs the write to have landed.
  const userTurnPushed: Promise<unknown> = gate
    ? gate.then((ok) => (ok ? stm.push(input.sessionId, userTurn, input.clientId) : undefined))
    : stm.push(input.sessionId, userTurn, input.clientId);

  // Single shared candidate fetch for all three memory tiers — this used to
  // be a separate LTM_user/MTM search here (just for the novelty score
  // below) PLUS retrieve() re-running the same two searches from scratch a
  // moment later (further down) plus its own LTM_client search. Fetching
  // once and handing the same candidates to both the novelty calc and
  // retrieve() (via its preFetched param) cuts 2 duplicate pgvector round
  // trips per turn down to zero.
  const candidateK = 20;
  const noCandidates = Promise.resolve([] as Awaited<ReturnType<typeof vectorStore.search>>);
  const [mtmCandidates, ltmUserCandidates, ltmClientCandidates] = await Promise.all([
    queryEmbedding ? vectorStore.search({ tier: "MTM", userId: input.userId, clientId: input.clientId, query: queryEmbedding, topK: candidateK }) : noCandidates,
    queryEmbedding ? vectorStore.search({ tier: "LTM_user", userId: input.userId, clientId: input.clientId, query: queryEmbedding, topK: candidateK }) : noCandidates,
    // Skipped entirely when the whole KB is already being inlined into the
    // system prompt below (see inlineKb) — no point spending an embedding
    // call's worth of pgvector search re-deriving a top-K slice of content
    // the model already has in full.
    inlineKb || !queryEmbedding
      ? noCandidates
      : vectorStore.search({ tier: "LTM_client", userId: null, clientId: input.clientId, query: queryEmbedding, topK: candidateK }),
  ]);
  const ltmUserAll = ltmUserCandidates.map((r) => r.rec);
  const mtmExisting = mtmCandidates.map((r) => r.rec);

  if (!gate) await userTurnPushed;
  // A speculative turn's caller sentence isn't in the history yet (it is written on confirmation): add it locally.
  const storedHistory = await stm.get(input.sessionId);
  const sttHistory = gate && !storedHistory.some((t) => t.id === userTurn.id) ? [...storedHistory, userTurn] : storedHistory;
  // Said once is enough: the care-team follow-up line must not be repeated after every distressed turn.
  const alreadyOfferedHandoff = sttHistory.some((t) => t.role === "agent" && HANDOFF_OFFER_RE.test(t.text));
  const emotionCtx = buildEmotionContext({
    current: fused,
    stm: sttHistory,
    ltmUser: ltmUserAll,
  });
  const emotionMs = Date.now() - turnStart;

  // Persona hysteresis (lib/emotion/persona-lock.ts) — kicked off here but
  // not awaited yet, same "run concurrently with retrieval/LLM prep, only
  // await right before it's actually needed" pattern as the diagnostics
  // promise below. Usually a cache hit (or one small Postgres read), but there's no
  // reason to serialize it ahead of the retrieval/memory-write work either.
  const personaLockPromise: Promise<PersonaLockResult> = resolvePersonaLock(input.sessionId, emotionCtx, gate ? { defer: effect } : undefined);

  // ── Phase 1 diagnostic instrumentation (off by default, see CONFIG.emotion.diagnosticMode) ──
  // Fired here but NOT awaited yet — kicked off concurrently with the
  // retrieval/LLM/guard work below and only awaited right before the trace
  // is assembled, so a slow diagnostics pass (e.g. the wav2vec2 acoustic ML
  // engine) overlaps with reply generation instead of blocking it. This is
  // the "emotion analysis runs in parallel, answering isn't gated on it"
  // fix — previously this was a plain serial `await` sitting entirely
  // before the LLM call even started.
  const diagnosticsPromise: Promise<DiagnosticEmotionResult | undefined> = wantsDiagnostics
    ? runDiagnosticEmotion(input.transcript, input.acousticFeatures, {
        stm: sttHistory,
        ltmUser: ltmUserAll,
      }, { textEmoResult, audioSignal: heuristicAudio, localOnnxResult: textEmoResult.localOnnx }, input.rawAudioPcm16k)
        .then((result) => {
          void logEvent(makeEvent(evBase, "emotion_diagnostic", result as unknown as Record<string, unknown>));
          // Live admin monitoring (components/admin/LiveCallMonitor.tsx) —
          // this was previously only logged to the DB, never published to
          // the session's live SSE channel, so the dashboard could only
          // ever show the thin fused emotion, never the per-engine
          // breakdown. Fire-and-forget, same as every other emitSessionEvent
          // call in this file — `result` is already fully computed here, so
          // this adds no blocking work to the turn.
          void emitEvent(input.sessionId, "emotion_diagnostic", result as unknown as Record<string, unknown>);
          return result;
        })
        .catch((err) => {
          console.warn("[Orchestrator] emotion diagnostic run failed:", err);
          return undefined;
        })
    : Promise.resolve(undefined);

  void logEvent(makeEvent(evBase, "utterance", {
    utteranceId: userTurn.id,
    role: userTurn.role,
    text: userTurn.text,
    sttConfidence: sttConf,
  }));
  void emitEvent(input.sessionId, "transcript", {
    role: "user",
    text: userTurn.text,
    sttConfidence: sttConf,
  });

  const emotionData = {
    // Ties each per-turn event to its utterance — turns can overlap (a
    // barge-in starts the next before the last finished logging), so
    // ordering alone can pair an emotion with the wrong sentence.
    utteranceId: userTurn.id,
    label: fused.label,
    intensity: fused.intensity,
    confidence: fused.confidence,
    confidenceCategory: fused.confidenceCategory,
    vad: fused.vad,
    trajectory: emotionCtx.trajectory,
    zDeviation: emotionCtx.zDeviation,
    flags: emotionCtx.flags,
    // Each side's own verdict before fusion, so a call can be audited turn
    // by turn (scripts/emotion-report.ts): what the words said, what the
    // voice said, and which one the fused label followed.
    textSignal: { label: textEmo.label, confidence: textEmo.confidence, engine: textEmoResult.selection.engine },
    audioSignal: audioEmo ? { label: audioEmo.label, confidence: audioEmo.confidence } : null,
    latencyMs: emotionLatencyMs,
  };
  // The durable "emotion" event and the live SSE are published ONCE, with the
  // model-refined label, as soon as the classifier answers (usually while the
  // reply is still being generated). If it fails, the fast-path label is used.
  let finalFused = fused;
  let finalEmotionData = emotionData;
  const emotionPublished: Promise<void> = modelEmotionPromise.then((modelLabel) => {
    if (modelLabel) {
      const textSignal: EmotionSignal = {
        label: modelLabel,
        intensity: Math.max(textEmo.intensity, modelLabel === "neutral" ? 0 : 0.5),
        confidence: 0.85,
        confidenceCategory: classifyConfidence(0.85),
        vad: HF_VAD_MAP[modelLabel],
        source: "text",
        at: Date.now(),
      };
      finalFused = fuseEmotion(textSignal, audioEmo);
      finalEmotionData = {
        ...emotionData,
        label: finalFused.label,
        intensity: finalFused.intensity,
        confidence: finalFused.confidence,
        confidenceCategory: finalFused.confidenceCategory,
        vad: finalFused.vad,
        textSignal: { label: modelLabel, confidence: 0.85, engine: "llm-classifier" as unknown as typeof emotionData.textSignal.engine },
      };
      userTurn.emotion = finalFused;
    }
    void logEvent(makeEvent(evBase, "emotion", finalEmotionData));
    void emitEvent(input.sessionId, "emotion", finalEmotionData);
    // Alert on severe feelings. Same call = same alert row (raiseCallAlert merges), so this
    // never duplicates the policy escalation below; priority follows how bad it actually is.
    // Once per call per feeling, and only for a confirmed turn.
    effect(() => {
      if (ALERT_LABELS.has(finalFused.label) && finalFused.confidence >= 0.5) {
        const key = `${input.sessionId}:${finalFused.label}`;
        if (!alertedEmotions.has(key)) {
          if (alertedEmotions.size > 2000) alertedEmotions.clear();
          alertedEmotions.add(key);
          void raiseAlert(supabaseService, {
            clientId: evBase.clientId,
            patientId: input.patientId ?? null,
            sessionId: input.sessionId,
            kind: `Caller sounded ${finalFused.label}`,
            detail: `"${input.transcript.slice(0, 120)}"`,
            priority: alertPriority({ label: finalFused.label, intensity: finalFused.intensity, text: input.transcript }),
          });
        }
      }
    });
  });

  // Issue #14: Use real acoustic metrics for CAI when available, fall back to heuristics
  const responseLength = input.transcript.split(/\s+/).length;
  const cai = calculateCAI({
    pitchVariation: input.acousticFeatures?.pitchVariation ?? (fused.vad.a > 0.3 ? 0.8 : 0.4),
    speakingRate: input.acousticFeatures?.speakingRateWPM ?? 140,
    interruptions: input.bargeInCount ?? 0,
    pauseDurationMs: input.acousticFeatures?.pauseDurationMs ?? 500,
    responseLength,
  });

  // Issue #14: Log acoustic features if available
  if (input.acousticFeatures) {
    void logEvent(makeEvent(evBase, "acoustic", {
      utteranceId: userTurn.id,
      rmsEnergy: input.acousticFeatures.rmsEnergy,
      pitchHz: input.acousticFeatures.pitchHz,
      pitchVariation: input.acousticFeatures.pitchVariation,
      speakingRateWPM: input.acousticFeatures.speakingRateWPM,
      pauseDurationMs: input.acousticFeatures.pauseDurationMs,
      pauseCount: input.acousticFeatures.pauseCount,
      durationMs: input.acousticFeatures.durationMs,
      zeroCrossingRate: input.acousticFeatures.zeroCrossingRate,
    }));
  }

  const caiData = {
    utteranceId: userTurn.id,
    score: cai.score,
    category: cai.category,
    explanation: cai.explanation,
  };
  void logEvent(makeEvent(evBase, "cai", caiData));
  void emitEvent(input.sessionId, "cai", caiData);

  const I = importanceScore({
    text: input.transcript,
    emotion: emotionCtx,
    novelty: queryEmbedding ? novelty(queryEmbedding, mtmExisting) : 1,
    recurrence: mtmExisting.filter((m) => m.topic && input.transcript.toLowerCase().includes(m.topic)).length,
    taskCriticality: taskCriticality(input.transcript),
    policyFlag: policyFlag(emotionCtx),
  });

  const retrievalStart = Date.now();
  // The memory write (embedding dedupe + a DB insert) feeds nothing the LLM
  // prompt uses, so it runs alongside retrieval and the LLM call and is only
  // awaited once the reply is already on its way (see memoryWritePromise below).
  // Nothing goes into the vector store while the embedding model is
  // unavailable (see lib/util/embed.ts): the turn stays in short-term memory.
  const noMemoryWrite = { tier: "STM" as const, recordId: undefined, merged: false } as Awaited<ReturnType<typeof writeMemory>>;
  const memoryWritePromise: Promise<Awaited<ReturnType<typeof writeMemory>>> = retrievalDegraded
    ? Promise.resolve(noMemoryWrite)
    : (gate ? gate : Promise.resolve(true)).then((ok) => !ok ? noMemoryWrite : writeMemory({
        utterance: userTurn,
        userId: input.userId,
        clientId: input.clientId,
        emotion: emotionCtx,
        importance: I,
      }).catch((err) => {
        console.error(`[Orchestrator] Memory write failed for ${input.sessionId}:`, err);
        return noMemoryWrite;
      }));
  const [retrieved] = await Promise.all([
    retrieve(
      {
        sessionId: input.sessionId,
        userId: input.userId,
        clientId: input.clientId,
        queryText: input.transcript,
        emotion: emotionCtx,
      },
      // Hand retrieve() the exact candidates/history already fetched above
      // instead of letting it re-query pgvector and stm.get() a second time.
      { stmTurns: sttHistory, mtm: mtmCandidates, ltmUser: ltmUserCandidates, ltmClient: ltmClientCandidates }
    ),
  ]);
  const retrievalMs = Date.now() - retrievalStart;

  const toSnippet = (r: (typeof retrieved.mtm)[number]): MemorySnippet => ({
    id: r.id,
    summary: r.summary,
    topic: r.topic,
    emotion: r.emotion,
    importance: r.importance_score ?? r.importance,
    ts: r.ts,
  });
  const mtmSnippets = retrieved.mtm.map(toSnippet);
  const ltmUserSnippets = retrieved.ltmUser.map(toSnippet);
  const ltmClientSnippets = retrieved.ltmClient.map(toSnippet);

  const policy = decidePolicy(emotionCtx);
  opts?.onEmotionResolved?.(fused.label, policy);

  void memoryWritePromise.then((memoryWrite) =>
    logEvent(makeEvent(evBase, "memory_write", {
      tier: memoryWrite.tier,
      recordId: memoryWrite.recordId,
      merged: memoryWrite.merged,
      importance: I,
    })),
  );

  void logEvent(makeEvent(evBase, "retrieval", {
    mtmIds: retrieved.mtm.map((m) => m.id),
    ltmUserIds: retrieved.ltmUser.map((m) => m.id),
    ltmClientIds: retrieved.ltmClient.map((m) => m.id),
    scores: retrieved.scores,
    explanations: retrieved.explanations,
    timeline: retrieved.timeline,
  }));

  void logEvent(makeEvent(evBase, "policy", {
    utteranceId: userTurn.id,
    acknowledgeFirst: policy.acknowledgeFirst,
    pace: policy.pace,
    allowUpsell: policy.allowUpsell,
    escalate: policy.escalate,
    notes: policy.notes,
  }));

  if (policy.escalate !== "none") {
    void logEvent(makeEvent(evBase, "escalation", {
      type: policy.escalate,
      reason: policy.notes.join(", ")
    }));
    // Feeds the same Needs Attention queue lib/scheduler/dispatcher.ts
    // writes to for exhausted/unresolved follow-ups (spec §11.4/§16.10) —
    // a live-call escalation is just as much a human-review case as a
    // scheduler one, and hospital staff shouldn't have to check two places.
    void raiseAlert(supabaseService, {
      clientId: evBase.clientId,
      patientId: input.patientId ?? null,
      sessionId: input.sessionId,
      kind: `Escalation (${policy.escalate})`,
      detail: `${policy.notes.join(", ") || "flagged by policy"} — caller said "${input.transcript.slice(0, 100)}"`,
      priority: alertPriority({ label: emotionCtx.current.label, intensity: emotionCtx.current.intensity, escalate: policy.escalate, text: input.transcript }),
    });
  }

  const personaLock = await personaLockPromise;

  // What earlier calls taught us (this patient + this agent + all agents) was
  // started right after the agent lookup (see learningPromise above) and ran in
  // parallel with the emotion/embedding work. Capped so a slow database can never
  // stall a live turn; cached for 30s so only a call's first turn pays for it.
  const learningContext = await Promise.race([
    learningPromise,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
  ]).catch(() => undefined);
  const carePlanContext = await Promise.race([
    carePlanPromise,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
  ]).catch(() => undefined);
  if (input.patientId) console.log(`[Orchestrator] learned context for this turn: ${learningContext ? `${learningContext.length} chars` : "none"} (client=${input.clientId} agent=${resolvedAgent?.id ?? "-"})`);

  // The booking block (doctors + rules, ~1.4k characters) is only useful when the conversation is about booking;
  // llm.ts applies the same test to decide whether to send tools at all.
  const aboutBooking = BOOKING_HINT.test(`${sttHistory.slice(-6).map((t) => t.text).join("\n")}\n${input.transcript}`);
  const bookingContext = resolvedAgent?.tenantId && aboutBooking
    ? await buildBookingContext(supabaseService, resolvedAgent.tenantId, resolvedAgent.enabledTools ?? []).catch(() => undefined)
    : undefined;

  const actionsBlock = actionsContext(input.sessionId);
  // The call's reply language, replayed from the caller's own turns (oldest first, this turn last).
  const callLanguage = resolveCallLanguage([
    ...sttHistory.filter((t) => t.role === "user" && t.id !== userTurn.id).map((t) => t.text),
    userTurn.text,
  ]);
  const llmContext = buildLLMContext({
    bookingContext: [bookingContext, actionsBlock].filter(Boolean).join("\n\n") || undefined,
    learningContext,
    carePlanContext: carePlanContext || undefined,
    languageLock: input.languageLock,
    callLanguage,
    userId: input.userId,
    clientId: input.clientId,
    userTurn,
    retrieved,
    emotion: emotionCtx,
    policy,
    customInstructions,
    personaLock,
    inlineKnowledgeBase: inlineKb ?? undefined,
    patientContext,
    language: input.language,
    speakerGender: resolvedAgent?.voicePersona?.startsWith("gnani:")
      ? parseGnaniPersona(resolvedAgent.voicePersona).gender
      : undefined,
  });

  const llmStart = Date.now();
  let llmReply;
  let guarded: GuardResult;

  if (opts?.onReplyChunk) {
    const onReplyChunk = opts.onReplyChunk;
    // STT-confidence gate is knowable before the LLM is even called — skip
    // the network round trip entirely and speak the clarification directly,
    // matching what guardOutput's whole-text version would have replaced
    // the reply with anyway (see guard.ts's clause-safe helpers doc).
    const beforeGate = guardBeforeLLM({ sttConfidence: sttConf, minStt: CONFIG.gates.minSttConfidence, language: input.language });
    if (beforeGate) {
      onReplyChunk(beforeGate.deflection);
      llmReply = { text: beforeGate.deflection, model: "none", usedLive: false };
      guarded = { ok: false, reasons: beforeGate.reasons, cleaned: beforeGate.deflection };
    } else {
      let clauseCount = 0;
      let spokenSoFar = "";
      const reasons: string[] = [];
      const speak = (clause: string) => {
        onReplyChunk(clause);
        spokenSoFar += (spokenSoFar ? " " : "") + clause;
      };

      llmReply = await generateReply({
        system: llmContext.system,
        user: llmContext.user,
        clientId: input.clientId,
        sessionId: input.sessionId,
        userId: input.userId,
        abortSignal: opts.abortSignal,
        // Tools act on the world: a speculative turn runs them only once it is confirmed.
        beforeTool: gate ? confirmed : undefined,
        language: input.language,
        // Reservation tools (check/create/modify/cancel_booking) used to be
        // a single global TOOLS array with no per-agent scoping — every
        // custom Agent Builder agent (a resume bot, an FAQ agent, anything)
        // got the exact same restaurant-booking tools as the hardcoded demo
        // agent, regardless of what that business actually does. Live-
        // reproduced: a resume agent, given a question it had no real
        // grounding to answer, called create_booking with entirely
        // fabricated customer data and attempted to send a confirmation
        // email. Fixed by migration_v29.sql's agents."enabledTools"
        // allowlist (see lib/agent/tools.ts's getToolsForAgent): a custom
        // agent only gets tools a hospital admin explicitly turned on for
        // it (Agent Builder's Tools tab), defaulting to none for every
        // agent, old or new — the hardcoded demo path (resolvedAgent unset)
        // keeps its original unconditional tool access unchanged.
        useTools: !resolvedAgent || (resolvedAgent.enabledTools?.length ?? 0) > 0,
        enabledTools: resolvedAgent ? resolvedAgent.enabledTools ?? [] : undefined,
        patientId: input.patientId,
        callerNumber: input.callerNumber,
        // Live-observed dashboard gap: the "transcript" SSE event for the
        // agent's turn only ever fired once, with the FULL final text,
        // after the whole reply (and every clause of real audio) had
        // already been spoken — so anyone watching the Live Dashboard saw
        // a complete sentence pop in well after the fact, not anything
        // resembling streaming. This fires on every raw token delta
        // instead, giving the dashboard a genuine word-by-word "typing"
        // view synced with what's actually happening. Pre-guard text only
        // — never spoken, never treated as final (see onRawDelta's doc in
        // llm.ts); the guarded "transcript" event below still carries the
        // authoritative final text.
        onRawDelta: (textSoFar) => {
          void emitEvent(input.sessionId, "transcript_delta", { role: "agent", text: textSoFar });
        },
        onClause: (rawClause) => {
          const { cleaned, reasons: cleanReasons } = cleanClause(rawClause, llmContext.citations);
          reasons.push(...cleanReasons);
          if (!cleaned) return;

          if (clauseCount === 0) {
            const { leadingClauses, reasons: openingReasons } = guardOpeningClause({
              firstClause: cleaned,
              policy,
              topRetrievalScore: topScore(retrieved),
              minRetrieval: CONFIG.gates.minRetrievalScore,
              allowedCitations: llmContext.citations,
            });
            reasons.push(...openingReasons);
            for (const lead of leadingClauses) speak(lead);
          }
          clauseCount++;
          speak(cleaned);
        },
      });

      const { trailingClause, reasons: trailingReasons } = guardTrailingClause({ fullSpokenText: spokenSoFar, policy, alreadyOfferedHandoff });
      reasons.push(...trailingReasons);
      if (trailingClause) speak(trailingClause);

      // Already guarded clause-by-clause above — no need (and real risk of
      // double-applying the ack/hedge injections) to run the whole-text
      // guardOutput() again. `cleaned` here is exactly what was spoken.
      guarded = { ok: true, reasons, cleaned: spokenSoFar || llmReply.text };
    }
  } else {
    llmReply = await generateReply({
      system: llmContext.system,
      user: llmContext.user,
      clientId: input.clientId,
      sessionId: input.sessionId,
      userId: input.userId,
      // See the streaming branch above for how tool access is now scoped
      // per-agent via enabledTools rather than an all-or-nothing flag.
      useTools: !resolvedAgent || (resolvedAgent.enabledTools?.length ?? 0) > 0,
      enabledTools: resolvedAgent ? resolvedAgent.enabledTools ?? [] : undefined,
      beforeTool: gate ? confirmed : undefined,
      patientId: input.patientId,
      callerNumber: input.callerNumber,
      language: input.language,
    });
    guarded = guardOutput({
      alreadyOfferedHandoff,
      reply: llmReply.text,
      allowedCitations: llmContext.citations,
      policy,
      sttConfidence: sttConf,
      topRetrievalScore: topScore(retrieved),
      minStt: CONFIG.gates.minSttConfidence,
      minRetrieval: CONFIG.gates.minRetrievalScore,
    });
  }
  const llmMs = Date.now() - llmStart;

  // A turn cancelled mid-generation (barge-in, or folded into the caller's
  // longer sentence by the telephony stream handler) never reached the
  // caller. llm.ts treats the aborted request like a provider failure and
  // returns its canned fallback ("Thanks for letting me know. To make sure
  // I help you correctly…"), which then went into the conversation memory,
  // the transcript and the post-call summary as if the agent had said it —
  // seen on a live call as that line repeated after every half-sentence.
  // Whatever WAS spoken before a barge-in is recorded separately
  // (recordInterruptedReply).
  if (opts?.abortSignal?.aborted) {
    // A confirmation spoken by this turn never reached the caller: let the next turn re-announce it.
    unannounceSince(input.sessionId, llmStart);
    throw new DOMException("Turn cancelled before its reply was used", "AbortError");
  }
  // A speculative turn ends here unless the call handler confirmed it; its caller sentence goes into history first.
  await confirmed();
  await userTurnPushed;

  const agentTurn: Utterance = {
    id: nanoid(8),
    role: "agent",
    text: guarded.cleaned,
    ts: Date.now(),
  };
  await stm.push(input.sessionId, agentTurn, input.clientId);
  void emitEvent(input.sessionId, "transcript", {
    role: "agent",
    text: guarded.cleaned,
  });

  void logEvent(makeEvent(evBase, "guard", {
    ok: guarded.ok,
    reasons: guarded.reasons,
  }));

  // Live explainability for the dashboard — which knowledge source (and
  // why) the reply actually drew from this turn, or that none cleared the
  // grounding bar and the predefined fallback/hedge language was used
  // instead (guard.ts's "retrieval below threshold — hedging factual
  // claim" reason is the exact signal for that). Fire-and-forget, built
  // entirely from data already computed above — adds no new work.
  {
    const topEntry = [...retrieved.scores].sort((a, b) => b.score - a.score)[0];
    const usedFallback = guarded.reasons.some((r) => r.includes("hedging factual claim"));
    const topExplanation = topEntry ? retrieved.explanations?.[topEntry.id] : undefined;
    const topTier = topEntry
      ? retrieved.mtm.some((m) => m.id === topEntry.id)
        ? "EVIDENCE (recent memory)"
        : retrieved.ltmUser.some((m) => m.id === topEntry.id)
          ? "USER_PROFILE"
          : retrieved.ltmClient.some((m) => m.id === topEntry.id)
            ? "CLIENT (knowledge base)"
            : "unknown"
      : null;
    void emitEvent(input.sessionId, "retrieval", {
      usedFallback,
      fallbackText: usedFallback ? guarded.cleaned : undefined,
      topSource: topTier,
      reason: topExplanation?.reason,
      similarity: topExplanation?.metrics.similarity,
      // True when the embedding model was unavailable this turn (no vector memory).
      degraded: retrievalDegraded,
    });
  }

  void logEvent(makeEvent(evBase, "llm_reply", {
    model: llmReply.model,
    usedLive: llmReply.usedLive,
    replyLength: guarded.cleaned.length,
  }));

  // Persist the agent's own utterance to session_logs the same way the
  // user's turn is (above) — llm_reply above only logs metadata, not the
  // text itself, so without this the Sessions history page could only ever
  // reconstruct half a transcript (the caller's side) after the fact; the
  // agent's replies previously existed only on the ephemeral SSE channel.
  void logEvent(makeEvent(evBase, "utterance", {
    utteranceId: agentTurn.id,
    role: agentTurn.role,
    text: agentTurn.text,
  }));

  // By now the diagnostics promise (kicked off back when emotionCtx was
  // built, well before retrieval/LLM/guard ran) has had the entire
  // retrieval+LLM+guard pipeline's worth of time to finish concurrently —
  // in practice this await resolves immediately. It only actually waits
  // when diagnostics is unusually slow, and even then it's capped by
  // CONFIG.emotion.localAudioMlLatencyBudgetMs/localOnnxLatencyBudgetMs
  // rather than the old unbounded wav2vec2 cold-load risk. Skipped
  // entirely under deferDiagnostics — see that option's doc for why real
  // phone calls can never let this gate their own turn-taking, however
  // small the worst case.
  // Normally settled long ago; the cap keeps a slow classifier off the hot path.
  await Promise.race([emotionPublished, new Promise<void>((r) => setTimeout(r, 400))]);
  const emotionCtxFinal =
    finalFused === fused ? emotionCtx : buildEmotionContext({ current: finalFused, stm: sttHistory, ltmUser: ltmUserAll });
  const emotionDiagnostics = opts?.deferDiagnostics ? undefined : await diagnosticsPromise;
  // Started before the LLM call; long since settled by the time the reply
  // finished, so this costs nothing on the hot path.
  const memoryWrite = await memoryWritePromise;

  return {
    reply: guarded.cleaned,
    trace: {
      utterance: userTurn,
      emotion: emotionCtxFinal,
      importance: I,
      memoryWrite,
      retrieved: {
        mtmIds: retrieved.mtm.map((m) => m.id),
        ltmUserIds: retrieved.ltmUser.map((m) => m.id),
        ltmClientIds: retrieved.ltmClient.map((m) => m.id),
        scores: retrieved.scores,
        explanations: retrieved.explanations,
        timeline: retrieved.timeline,
        mtmSnippets,
        ltmUserSnippets,
        ltmClientSnippets,
      },
      policy,
      guardReasons: guarded.reasons,
      llmModel: llmReply.model,
      usedLiveLlm: llmReply.usedLive,
      cai,
      inputGuardResult: inputGuard,
      timings: {
        emotionMs,
        retrievalMs,
        llmMs,
        totalMs: Date.now() - turnStart,
      },
      acousticFeatures: input.acousticFeatures,
      emotionDiagnostics,
      agent: resolvedAgent,
      personaLock,
    },
  };
}

/**
 * Persists whatever the agent had genuinely spoken before a barge-in cut
 * the turn short — a live-reported gap: on interruption, handleTurn()'s
 * promise simply rejects (see stream-handler.ts's onTranscript catch
 * block), and the partial reply that was ALREADY audibly spoken before the
 * caller interrupted was never written to STM or session_logs at all. That
 * meant the model had no memory of its own half-finished sentence on the
 * very next turn — it could repeat itself, contradict what it just started
 * saying, or simply act as if that thought never came up.
 *
 * Called from stream-handler.ts (the only place that actually knows which
 * clauses made it to the phone line before the barge-in's generation bump
 * silently dropped the rest — orchestrator itself has no concept of
 * "generation" and can't tell truly-spoken text from a clause that was
 * computed but never played). The trailing "…" is deliberate: it's the
 * clearest possible signal to the model, reading its own STM history next
 * turn, that this thought was left unfinished — letting it naturally
 * decide whether to pick the thread back up or move on, the same way a
 * person would read "I was saying, we should—" and understand it got cut
 * off, rather than treating it as a complete, final sentence.
 */
export async function recordInterruptedReply(opts: {
  sessionId: string;
  userId: string;
  clientId: string;
  /** What the caller actually heard before cutting in (lib/realtime/playback-ledger.ts). */
  partialText: string;
  /** What was prepared but never heard — logged for the call replay, not put in the conversation memory. */
  unheardText?: string;
}): Promise<void> {
  const trimmed = opts.partialText.trim();
  if (!trimmed) return;

  const agentTurn: Utterance = {
    id: nanoid(8),
    role: "agent",
    text: `${trimmed}…`,
    ts: Date.now(),
  };
  await stm.push(opts.sessionId, agentTurn, opts.clientId);

  const evBase = { sessionId: opts.sessionId, userId: opts.userId, clientId: opts.clientId };
  void logSessionEvent(makeEvent(evBase, "utterance", {
    utteranceId: agentTurn.id,
    role: agentTurn.role,
    text: agentTurn.text,
    interrupted: true,
    ...(opts.unheardText ? { unheard: opts.unheardText.slice(0, 500) } : {}),
  }));
  void emitSessionEvent(opts.sessionId, "transcript", {
    role: "agent",
    text: agentTurn.text,
    interrupted: true,
  });
}

/**
 * Records an agent's scripted opening line (Agent Builder's `greeting`
 * field) into the same places a normal LLM-generated reply would land —
 * STM (so the model has it in context if the caller refers back to it) and
 * session_logs/the live transcript SSE feed (so call history and the Live
 * Dashboard show it as the first line of the conversation, not a gap).
 *
 * Deliberately NOT routed through generateReply()/handleTurn() — a
 * configured greeting is static text the hospital wrote, not something to
 * regenerate per call. The caller (server.ts for the browser test drawer,
 * stream-handler.ts for real calls) is responsible for actually speaking
 * it through whichever TTS engine that call resolved — this only handles
 * the bookkeeping, identically for both call paths.
 */
export async function announceGreeting(opts: { sessionId: string; userId: string; clientId: string; text: string }): Promise<void> {
  const trimmed = opts.text.trim();
  if (!trimmed) return;

  const agentTurn: Utterance = {
    id: nanoid(8),
    role: "agent",
    text: trimmed,
    ts: Date.now(),
  };
  await stm.push(opts.sessionId, agentTurn, opts.clientId);

  const evBase = { sessionId: opts.sessionId, userId: opts.userId, clientId: opts.clientId };
  void logSessionEvent(makeEvent(evBase, "utterance", {
    utteranceId: agentTurn.id,
    role: agentTurn.role,
    text: agentTurn.text,
    isGreeting: true,
  }));
  void emitSessionEvent(opts.sessionId, "transcript", {
    role: "agent",
    text: agentTurn.text,
  });
}
