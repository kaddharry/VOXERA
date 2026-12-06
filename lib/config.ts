/** Which calling pipeline answers a call: the in-process Twilio Media Stream handler, or the LiveKit Agents worker. */
export type CallEngine = "custom" | "livekit";

export const CONFIG = {
  // Global default call engine (CALL_ENGINE=custom|livekit). A phone number can override it
  // (phone_numbers.callEngine, sql/migration_v38.sql); see lib/telephony/call-engine.ts.
  // Anything but "livekit" means "custom", so a typo can never take calls off the proven path.
  callEngine: {
    default: (process.env.CALL_ENGINE?.trim().toLowerCase() === "livekit" ? "livekit" : "custom") as CallEngine,
  },
  memory: {
    stmMaxTurns: 12,
    tierThresholds: { mtm: 0.3, ltm: 0.7 },
    mergeSimilarity: 0.93,
    decayTau0Ms: 1000 * 60 * 60 * 24 * 7,
    decayLambda: 2.0,
    ltmRecurrenceK: 3,
  },
  importance: {
    alpha: 0.3,
    beta: 0.2,
    gamma: 0.1,
    delta: 0.1,
    epsilon: 0.25,
    zeta: 0.05,
  },
  retrieval: {
    // ltmClient raised 3 -> 6: a knowledge-base document can be dozens of
    // chunks (e.g. a multi-page resume/deck), and with real semantic
    // embeddings now driving ranking (see lib/util/local-embedder.ts) a
    // broader top-K surfaces more of the document's actual breadth per turn
    // instead of only ever showing the 3 highest-scoring chunks — directly
    // targets "the PDF has more in it than what the agent ever mentions".
    topK: { mtm: 6, ltmUser: 3, ltmClient: 6 },
    w: { sem: 0.45, emo: 0.2, rec: 0.15, imp: 0.15, stale: 0.05, redund: 0.15 },
    tauFreshMs: 1000 * 60 * 60 * 24 * 3,
    minSemScore: 0.35,
  },
  gates: {
    minSttConfidence: 0.55,
    minEmotionConfidence: 0.5,
    minRetrievalScore: 0.4,
  },
  stt: {
    // Deepgram live-transcription turn-detection knobs (lib/deepgram/live.ts).
    // `endpointing` is how long a word group must go quiet before Deepgram
    // marks it is_final; `utteranceEndMs` is the additional trailing-silence
    // gap (needs vad_events=true) that decides the CALLER'S TURN is actually
    // over, not just one word group. Both used to be flat 900/1000 — a pure
    // silence timer that alone added up to ~1.9s of dead air per turn before
    // handleTurn() was even invoked, the single biggest fixed latency cost
    // in the whole pipeline.
    //
    // utteranceEndMs is capped at Deepgram's own hard minimum of 1000ms —
    // verified live: any value below 1000 gets the WebSocket handshake
    // itself rejected with a flat HTTP 400 ("Bad Request") before a
    // connection is ever established, not a soft/ignored clamp. An earlier
    // version of this config set it to 600 and it looked fine in code
    // review and typechecked cleanly, but broke STT entirely the moment a
    // real call/browser session tried to connect — this is a real API
    // constraint, not a tunable. endpointingMs has no such floor and stays
    // lowered; tune it further only against real call recordings, since too
    // aggressive a cut reintroduces the "ordinary mid-sentence thinking
    // pause gets split into two turns" bug documented in live.ts.
    endpointingMs: 300,
    // Raised from Deepgram's own hard floor (1000ms) to 1300ms — live
    // feedback compared this agent unfavorably against a competitor's that
    // "wouldn't start until I complete my sentence," even with an ordinary
    // mid-sentence pause. 1000ms was cutting in too early on a caller who
    // just paused to think for a beat. This trades ~300ms of extra silence
    // before the agent responds (small next to the multi-second LLM/TTS
    // pipeline it's already waiting on) for turn-taking that actually
    // waits for the caller to finish, which matters more for how natural a
    // call feels than shaving another 300ms off response time would.
    // Raised again to 1700ms for patient calls: on a scripted test call a
    // patient's ordinary thinking pause ("I'm really worried that
    // something … went wrong in the surgery") ended the turn 3 times out of
    // 8. Someone recovering from surgery pauses more than a sales lead;
    // stream-handler.ts also now merges a continuation that arrives before
    // the reply starts, so this only needs to cover the common case.
    utteranceEndMs: 1700,
    // Adaptive end-of-turn (lib/deepgram/live.ts endpointHoldMs). Deepgram's
    // `speech_final` fires after `endpointingMs` of silence; instead of then
    // always waiting for UtteranceEnd (utteranceEndMs above — 1.7s of dead
    // air on EVERY turn), how much longer to wait depends on whether what
    // the caller said already sounds finished:
    //  - ends in . ? ! or the Devanagari danda -> a finished sentence: only
    //    `completeHoldMs` more, so the agent starts ~1.2s sooner.
    //  - ends mid-thought (trailing "and"/"but"/"the"/comma/"um") -> keep
    //    waiting `incompleteHoldMs` (UtteranceEnd stays as the backstop).
    //  - anything else -> `uncertainHoldMs`.
    // New speech during the hold cancels it, and stream-handler.ts still
    // merges a continuation that arrives before the reply starts speaking,
    // so a too-early cut costs one discarded LLM call, never a lost word.
    completeHoldMs: 450,
    uncertainHoldMs: 900,
    incompleteHoldMs: 1500,
    // Gnani: if its VAD heard the caller start again during the hold but no
    // words follow (a cough, a breath), finish the turn after this long anyway.
    gnaniResumeFallbackMs: 2500,
    // A caller who pauses, hears the agent begin to answer, and carries on
    // talking within this long of the turn starting was still mid-sentence:
    // the two halves are answered as ONE sentence instead of two replies
    // (lib/realtime/turn-continuation.ts).
    continuationWindowMs: 3000,
    // …provided the rest of the sentence arrives within this long.
    continuationKeepMs: 15000,
  },
  // Local, in-process voice-activity detection on the caller's inbound audio
  // (lib/audio/vad.ts) — no network round trip, so it reacts in 20ms frames
  // instead of waiting for a transcript. Decides what is a REAL interruption:
  // sustained, near-field caller speech — not a cough, a filler, a TV or a
  // second person talking in the background.
  vad: {
    /** Frame RMS must beat noiseFloor * this to count as speech at all. */
    noiseFloorMultiplier: 3.5,
    /** ...and never be below this absolute RMS (16-bit PCM units). */
    minSpeechRms: 450,
    /** Once the caller's own voice level is learned, a frame must reach this
     * fraction of it to count as THEM (a quieter background talker doesn't). */
    nearFieldRatio: 0.3,
    /** Speech frames needed before the caller's voice level counts as learned. */
    calibrationFrames: 20,
    /** Sustained speech required to interrupt the agent on energy alone
     * (before/without a transcript) — longer than any "mm-hm"/"yeah". */
    bargeInSustainedMs: 650,
    /** Test drawer: after the browser reports the caller talking over the agent, how long to wait for proof
     * (real words, or bargeInSustainedMs of loud speech) before treating it as echo/noise and carrying on. Gnani
     * sends text only after the caller pauses, so this covers a short sentence plus that delay. */
    bargeInConfirmMs: 2200,
    /** A transcript-triggered barge-in also needs this much near-field speech
     * in the last second, else it is a background voice / STT hallucination. */
    minSpeechForBargeInMs: 100,
    /** A whole turn with less near-field speech than this is background
     * chatter, not the caller — dropped instead of answered. */
    minSpeechForTurnMs: 140,
    /** Energy-only barge-in switch (needs a learned caller level, so it never
     * fires on the greeting or on speakerphone echo of the agent's own voice). */
    energyBargeIn: true,
  },
  deepgram: {
    sttModel: "nova-2-general",
    sttTier: "enhanced",
    // Aura-2 (verified live against Deepgram's REST /v1/speak — all four
    // aura-2-*-en names below return HTTP 200) — faster and more natural
    // than Aura-1, same voice names carried over. TTS was never the
    // bottleneck (already ~280-375ms to first audio byte on Aura-1), so this
    // is a strict quality/speed upgrade rather than a fix for a measured
    // problem.
    ttsModel: "aura-2-asteria-en", // Default: female, friendly
    language: "en",
    // BUG-E19 (resolved 2026-11-05): this USED to be a single global switch
    // that hardcoded every Deepgram-provider call to model "nova-2" +
    // language "en", full stop — a Hindi/Hinglish-configured tenant/agent
    // still got English-only STT, which could badly mistranscribe (or fail
    // to transcribe at all) non-English speech. lib/deepgram/live.ts now
    // decides this PER CALL from the resolved speech language
    // (DeepgramLiveOptions.language — see its doc) instead: any call
    // actually configured for Hindi/Hinglish/auto/another Indian language
    // gets nova-3 + language=multi + language_hint=hi/en automatically, and
    // an English-configured call is completely unaffected (same nova-2/en
    // as before, no latency/cost change). This flag now only matters as the
    // fallback default for a caller that doesn't pass `language` at all.
    // Per Deepgram's own docs (checked live, 2026-11-05): nova-2's
    // `language=multi` code-switching only covers Spanish+English — Hindi+
    // English code-switching needs `model=nova-3` with `language=multi`
    // plus `language_hint=hi` and `language_hint=en`, which is what the
    // per-call path above now sends. Also note: Deepgram's documented
    // output for Hindi on nova-2/nova-3 is Devanagari script, NOT romanized
    // text (`hi-Latn` only exists on the legacy `nova`/`base` models) —
    // lib/emotion/lexicon.ts's Hinglish entries (BUG-E18) are Latin-script
    // and won't match Devanagari output; see the separate Devanagari
    // entries added alongside them for that.
    sttHindiCodeSwitching: false,
    // FR-25: Available voice personas for businesses to choose from
    voicePersonas: {
      "female-friendly": { model: "aura-2-asteria-en", label: "Female · Friendly" },
      "male-formal": { model: "aura-2-orion-en", label: "Male · Formal" },
      "female-formal": { model: "aura-2-athena-en", label: "Female · Formal" },
      "male-friendly": { model: "aura-2-arcas-en", label: "Male · Friendly" },
    } as Record<string, { model: string; label: string }>,
  },
  llm: {
    // Preemptive turns (lib/realtime/speculative-turn.ts): start preparing the reply when the caller pauses,
    // during the end-of-turn wait, and release it only once the turn is confirmed. Off with VOXERA_PREEMPTIVE=0.
    preemptiveTurns: process.env.VOXERA_PREEMPTIVE !== "0",
    // Order is the fallback priority, tried top to bottom by generateReply()
    // (lib/agent/llm.ts) until one succeeds. Groq is now first: Groq's whole
    // product is running open models on custom LPU inference hardware for
    // very low per-token latency. ZenMux and OpenAI stay as fallbacks for
    // when Groq's key/quota isn't available. Each entry's `envKey` is read
    // by KeyRotator (lib/util/keys.ts), which already supports
    // comma-separated multi-key rotation for ANY of these. baseURL/model are
    // env-overridable (GROQ_MODEL / ZENMUX_BASE_URL / ZENMUX_MODEL) since
    // exact model catalogs are account/deployment-specific and change over
    // time (Groq in particular has fully removed models it once supported —
    // check `GET /openai/v1/models` with your key if a default below goes
    // stale).
    providers: [
      {
        name: "groq",
        baseURL: "https://api.groq.com/openai/v1",
        // Latency-overhaul finding, verified live against this account's
        // actual catalog (`GET /openai/v1/models`) and a real streaming
        // end-to-end harness (scripts/e2e_latency_test.ts): every
        // tool-calling-capable model this account can currently reach
        // ("openai/gpt-oss-20b"/"120b", previously the default) is a
        // reasoning model. Even at `reasoning_effort: "low"`, gpt-oss-20b
        // was repeatedly measured spending 1.5-5+ seconds of real wall time
        // on invisible reasoning tokens before ever emitting the first
        // VISIBLE content token against this codebase's actual system
        // prompts — the streaming pipeline itself delivered that content
        // instantly once the model finally produced it, so this was
        // unambiguously model "thinking" time, not a pipeline bottleneck.
        // "qwen/qwen3.6-27b" supports `reasoning_effort: "none"` (a value
        // gpt-oss rejects), which measured a consistent ~240-400ms
        // time-to-first-content-token on the identical real prompts/tools —
        // still correctly calls tools (verified live) — a 4-10x improvement
        // with no code change beyond the model/param swap. "allam-2-7b" is
        // faster still (~100ms) but doesn't support tool calling at all — a
        // non-starter since every live turn needs tools.
        model: process.env.GROQ_MODEL || "qwen/qwen3.6-27b",
        envKey: "GROQ_API_KEYS",
        reasoningEffort: "none" as const,
        hideReasoning: true,
        // Hindi/Indic turns go to a stronger multilingual model. qwen3.x-27b
        // was live-measured producing word-salad Hindi at reasoning "none"
        // (even stray Bengali characters), planning text in the visible
        // reply at "low", and 5-17s turns; gpt-oss-120b at "low" answered
        // in clean, simple Hindi in ~1s. English stays on the fast model.
        nonEnglishModel: "openai/gpt-oss-120b",
      },
      // Second Groq ORGANIZATION (not just another key) — set
      // GROQ_API_KEYS_2 (comma-separated, same format as GROQ_API_KEYS) to
      // enable. Groq's daily token quota (TPD) is scoped per-organization,
      // not per-key (see lib/util/keys.ts's isOrgWideRateOrQuotaLimit
      // comment) — the 3 keys already in GROQ_API_KEYS all share ONE 200k
      // tokens/day pool, verified live: when it's exhausted, all 3 fail
      // identically at once. A key from a genuinely separate Groq account
      // has its own independent quota, so this is real redundancy where
      // GROQ_API_KEYS is not. Ordered right after the primary Groq entry —
      // same speed profile — so a caller only falls through to the much
      // slower ZenMux (3-5x higher TTFT, measured live) after BOTH Groq
      // orgs are unavailable. A no-op (skipped entirely, same as any
      // provider with no key configured) until GROQ_API_KEYS_2 is set.
      {
        name: "groq-2",
        baseURL: "https://api.groq.com/openai/v1",
        model: process.env.GROQ_MODEL || "qwen/qwen3.6-27b",
        envKey: "GROQ_API_KEYS_2",
        reasoningEffort: "none" as const,
        hideReasoning: true,
        nonEnglishModel: "openai/gpt-oss-120b",
      },
      // Gnani Evon (https://docs.gnani.ai/api/LLM/overview.md) — OpenAI-
      // compatible, 11 Indian languages, tool calling. Early-access: the
      // key needs the "LLM" scope (otherwise 403 SCOPE_NOT_ALLOWED), so this
      // is skipped until GNANI_LLM_API_KEY is set. Free-plan limits are
      // tight (1 concurrent request, 100K tokens/day), hence a fallback for
      // Indian-language turns, not the primary. Thinking is off by default
      // via reasoningEffort "none" (voice latency).
      {
        name: "gnani-evon",
        baseURL: "https://api.vachana.ai/v1",
        model: "evon-v3.5",
        envKey: "GNANI_LLM_API_KEY",
        reasoningEffort: "none" as const,
        nonEnglishOnly: true,
      },
      {
        name: "zenmux",
        baseURL: process.env.ZENMUX_BASE_URL || "https://zenmux.ai/api/v1",
        model: process.env.ZENMUX_MODEL || "openai/gpt-4o-mini",
        envKey: "ZENMUX_API_KEY",
      },
    ] as Array<{ name: string; baseURL: string; model: string; envKey: string; reasoningEffort?: "none" | "low" | "medium" | "high"; hideReasoning?: boolean; nonEnglishModel?: string; nonEnglishOnly?: boolean }>,
    maxInputTokens: 6000,
    // Raised from 160 — real replies were measured well under the old cap
    // (150-260 chars, ~50-80 tokens) even for questions that should've
    // gotten a fuller answer, so the shortness wasn't token truncation, it
    // was the CORE RULES' voice-style instruction defaulting to "1-2 short
    // sentences" for everything (see context.ts rule #4, now intent-aware:
    // quick factual questions stay short, open-ended ones like "tell me
    // about your experience" get a real multi-sentence answer). This is
    // headroom for that fuller answer to not get cut off mid-sentence with
    // streaming enabled — TTS starts on clause 1 immediately either way, so
    // a longer reply no longer means a longer wait before the caller hears
    // anything, just a slightly longer total reply.
    maxOutputTokens: 300,
    // Calls on a reasoning model (gpt-oss for Hindi/Indic, tool agents): the hidden reasoning shares
    // max_tokens with the reply, so 300 cut long Hindi replies off mid-sentence.
    maxOutputTokensReasoning: 800,
  },
  taskCritical: [
    "payment",
    "refund",
    "cancel",
    "medical",
    "legal",
    "safety",
    "signal",
    "outage",
    "password",
    "charge",
    "escalate",
  ],
  knowledge: {
    chunkSize: 500,
    chunkOverlap: 100,
    maxFileSizeBytes: 10 * 1024 * 1024,
    allowedMimeTypes: [
      "text/plain",
      "application/pdf",
      "text/markdown",
      "text/csv",
      "application/json",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
    ] as string[],
    /**
     * Minimum text-layer content length before extracted PDF text is
     * trusted. Below this, lib/knowledge/pdf.ts's OCR fallback kicks in
     * instead. Live-verified this matters: a real graphic-design menu PDF
     * (all text rendered as vector paths, no text layer at all) returned
     * ZERO text items from pdfjs-dist's own getTextContent() — a
     * previous version of this check (using the pdf-parse library, since
     * removed) passed a near-empty extraction through anyway and silently
     * "succeeded" with a single near-content-free chunk, making the agent
     * unable to answer anything from a document that LOOKED successfully
     * ingested in the UI.
     */
    minRealTextChars: 20,
    /** Safety cap on how many pages OCR will process for one document —
     * OCR is slow (multiple seconds per page) and only runs at ingest
     * time (never blocks a live call turn), but an unbounded scanned
     * multi-hundred-page document could still make an upload request hang
     * far too long. */
    ocrMaxPages: 15,
    /**
     * Minimum acceptable Tesseract OCR confidence (0-100, its own reported
     * mean confidence across recognized text) before the extraction is
     * trusted enough to ingest. Added after a real tenant upload (a
     * decorative/stylized restaurant menu image) sailed through with no
     * quality check at all — Tesseract happily returned text like "Black
     * Paper ... $27" (garbled from what's presumably "Black Pepper") and,
     * for a second page region, near-total noise ("ANS oN 'e S atl TA |
     * ARS") — both got embedded and stored as trusted LTM_client evidence,
     * so the live agent cited genuinely unreadable OCR noise as fact and
     * gave a different, wrong reading of the same garbled text on every
     * regeneration. Below this threshold, extractPdfText() throws instead
     * of returning the text, which ingestDocument() already turns into a
     * clear "failed" document status with an error message — the same
     * treatment as "no extractable text" — rather than silently ingesting
     * something no one should trust as fact. 55 is deliberately not very
     * strict — real menus/flyers with an ordinary photo/scan still clear
     * this comfortably; it's aimed at "this is mostly noise," not "this
     * has a few OCR misreads."
     */
    minOcrConfidence: 55,
    /**
     * Above this many chunks for one document, group them into
     * "stacks" of ~stackGroupSize chunks each and generate a one-line LLM
     * summary per stack (lib/knowledge/ingest.ts's writeStackSummaries()) — the summary itself
     * becomes a normally-retrievable top-level record, and its detail
     * chunks stay retrievable underneath it via `stackId`. Below this
     * threshold, chunks are retrieved directly with no extra hierarchy —
     * a 1-page menu (1 chunk) never touches this path at all, matching
     * "only big or multiple files should be made into this format."
     */
    stackThresholdChunks: 20,
    stackGroupSize: 8,
  },
  telephony: {
    // FR-19: Max concurrent calls before queue/reject logic kicks in
    maxConcurrentCalls: 10,
    // Twilio mulaw audio spec (do not change — Twilio always sends 8kHz mulaw)
    sampleRate: 8000,
    encoding: "mulaw" as const,
    // Issue #14: Energy threshold for barge-in detection (16-bit PCM RMS).
    // Only trigger TTS interruption when caller audio exceeds this level.
    // Prevents false barge-ins from background noise. Was 500 — live testing
    // showed room static/AC hum on some lines registering enough RMS to
    // falsely trigger; raised to reduce that without requiring a shout to
    // interrupt (typical speech RMS is 1000-6000+, see the energyNorm
    // normalization in lib/emotion/audio-emotion.ts).
    bargeInEnergyThreshold: 800,
    // Zero-crossing-rate band a loud frame's ZCR must fall inside to be
    // treated as speech-shaped rather than background noise (see
    // computeFrameZeroCrossingRate's doc in lib/audio/acoustic.ts). A
    // near-DC hum (AC/electrical noise) sits near 0; broadband static/hiss
    // sits near 1; real speech (voiced + unvoiced sounds mixed) lands
    // comfortably in between. Deliberately wide — the failure mode of
    // missing a real interruption is worse than occasionally letting a
    // noise burst through, so this only needs to catch the obvious extremes.
    bargeInMinZcr: 0.02,
    bargeInMaxZcr: 0.45,
    // How many CONSECUTIVE 20ms Twilio media frames must exceed
    // bargeInEnergyThreshold before the raw-RMS fallback fires a barge-in.
    // A single frame (20ms) is enough for a click/cough/static burst to
    // false-trigger and cut the agent off mid-sentence over nothing; 2
    // frames (40ms) is still imperceptibly fast for a real interruption
    // but requires the sound to actually sustain, which background noise
    // rarely does. Deepgram's own model-based VAD signal (see
    // stream-handler.ts's onSpeechStarted) is unaffected by this and stays
    // the primary, more reliable trigger — this only tightens the raw
    // energy fallback.
    bargeInSustainFrames: 2,
    // Issue #14: Silence threshold for pause detection in acoustic analysis
    // (lib/audio/acoustic.ts's detectPauses()). Was 200 and, until now, only
    // duplicated by a hardcoded local constant in acoustic.ts rather than
    // actually read from here — raised modestly to treat more low-level
    // background noise as silence, still well below genuine speech energy.
    silenceEnergyThreshold: 300,
  },
  emotion: {
    /**
     * When true, the orchestrator additionally runs the full diagnostic
     * engine comparison (HF + Lexicon + Local ONNX + Acoustic) on every turn
     * and attaches it to the trace/session log. Off by default in production
     * to avoid the extra local-model inference and logging cost on every
     * live call — enable for debugging or via scripts/test-emotion-diagnostic.ts,
     * or for a measured test call with EMOTION_DIAGNOSTICS=on in .env.local
     * (scripts/emotion-report.ts then shows every engine's verdict per turn).
     */
    diagnosticMode: process.env.EMOTION_DIAGNOSTICS === "on",
    /** Strict latency budget (ms) for the HuggingFace API call. */
    hfLatencyBudgetMs: 200,
    /**
     * Latency budget (ms) for the local ONNX text-emotion model
     * (lib/emotion/local-emotion-classifier.ts). Higher than the HF budget
     * because it's a one-time model-load cost on cold start, not a per-call
     * network round trip — once warm it typically finishes in single-digit
     * ms. Doesn't actually cancel the in-flight classification (JS can't
     * abort mid-inference), just stops the production turn from waiting on
     * it past this point.
     */
    localOnnxLatencyBudgetMs: 500,
    /**
     * Latency budget (ms) for the wav2vec2 local acoustic-ML diagnostic
     * engine (lib/emotion/local-audio-detect.ts). Unlike the text ONNX
     * model, this one has no existing race/timeout at all — verified live,
     * its cold load is ~56s and even warm inference is ~330ms, both far
     * past what a live turn can afford to block on. This budget is enforced
     * by runDiagnosticEmotion() (lib/emotion/emotion-debug.ts) the same way
     * localOnnxLatencyBudgetMs is: it doesn't cancel in-flight inference,
     * it just stops the diagnostics pass from waiting on it past this point.
     */
    localAudioMlLatencyBudgetMs: 1500,
    /** How long the live decision waits for the trained voice model (wav2vec2) before using the hand-written voice rule. */
    liveAudioMlBudgetMs: 1000,
    /** Maximum audio confidence for short utterances (<5s). */
    audioConfidenceCeiling: 0.75,
    /** Maximum audio confidence for long utterances (>8s) with clear patterns. */
    audioConfidenceCeilingLong: 0.85,
    /** Minimum confidence margin required for one engine to override another in fusion. */
    fusionConfidenceMargin: 0.15,
    /** Below this confidence, both engines are effectively guessing → default to neutral. */
    fusionMinConfidence: 0.3,
    /**
     * Persona hysteresis (see lib/emotion/persona-lock.ts): how many
     * consecutive turns must show the OPPOSITE valence direction from the
     * currently locked tone before the agent's persona actually shifts.
     * E.g. a caller who started angry (negative) stays getting the
     * de-escalating persona until 4 turns in a row read positive — not on
     * the first positive-sounding turn, which is exactly the "don't flip
     * tone on noise" behavior this was built for. Distress always
     * overrides this immediately regardless of streak — see the safety
     * override in resolvePersonaLock().
     */
    personaLockStreakThreshold: 4,
  },
} as const;
