import { handleTurn, type HandleTurnOpts, type TurnInput } from "../agent/orchestrator";
import { normalizeTranscript } from "../agent/transcript-language";
import { detectLanguageRequest, type RequestedLanguage } from "../agent/language-request";
import type { TurnMarks } from "../realtime/turn-latency";
import type { LivekitCallContext } from "./call-context";

export interface BridgeOptions {
  /** BCP-47-ish speech language for the call ("en-IN", "hi-IN"); drives emotion-model choice inside handleTurn. */
  language?: string;
  /** Called with each prosody/emotion result as soon as the orchestrator knows it. */
  onEmotionResolved?: HandleTurnOpts["onEmotionResolved"];
}

/**
 * The only seam between LiveKit and VOXERA's business logic. LiveKit owns audio, VAD, turn-taking and TTS; this
 * class turns "the caller finished a sentence" into handleTurn() (emotion, memory, care plan, tools, guard rails —
 * all unchanged) and hands the reply back clause by clause for LiveKit to speak as it arrives.
 */
export class LivekitTurnBridge {
  private languageLock: RequestedLanguage | null = null;
  private current: AbortController | null = null;

  constructor(private readonly call: LivekitCallContext, private readonly opts: BridgeOptions = {}) {}

  /** Cancels the reply being generated (the caller talked over the agent). */
  interrupt(): void {
    this.current?.abort();
    this.current = null;
  }

  /** Streams the reply to one caller sentence. Ends quietly when interrupted; never throws. */
  async *reply(transcript: string, marks?: TurnMarks): AsyncGenerator<string, void, void> {
    this.current?.abort();
    const abort = new AbortController();
    this.current = abort;

    const queue: string[] = [];
    let finished = false;
    let wake: (() => void) | null = null;
    const notify = () => { wake?.(); wake = null; };

    const run = (async () => {
      try {
        // Same one-language-per-utterance step as the custom engine; a no-op unless the transcript is split across scripts.
        const spoken = await normalizeTranscript(transcript, { clientId: this.call.clientId });
        const requested = detectLanguageRequest(transcript);
        if (requested) this.languageLock = requested;
        const input: TurnInput = {
          sessionId: this.call.sessionId,
          userId: this.call.userId,
          clientId: this.call.clientId,
          agentId: this.call.agentId,
          patientId: this.call.patientId,
          callerNumber: this.call.callerNumber,
          transcript: spoken,
          language: this.opts.language,
          languageLock: (requested ?? this.languageLock) ?? undefined,
          sttConfidence: 0.9,
          audioEmotion: null,
        };
        await handleTurn(input, {
          abortSignal: abort.signal,
          deferDiagnostics: true,
          onEmotionResolved: this.opts.onEmotionResolved,
          onReplyChunk: (clause) => { if (!abort.signal.aborted) { queue.push(clause); notify(); } },
        });
      } catch (err) {
        if (!abort.signal.aborted) console.error(`[LiveKit] handleTurn failed for ${this.call.callSid}:`, err);
      } finally {
        finished = true;
        notify();
      }
    })();

    try {
      while (true) {
        if (abort.signal.aborted) return;
        const clause = queue.shift();
        if (clause !== undefined) {
          marks?.firstClause();
          yield clause;
          continue;
        }
        if (finished) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      // Consumer stopped early (LiveKit interrupted the speech): stop paying for the rest of the reply.
      if (this.current === abort) this.current = null;
      abort.abort();
      void run;
    }
  }
}
