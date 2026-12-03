import { CONFIG } from "../config";
import { endpointHoldMs } from "../deepgram/live";

/**
 * End-of-turn for Gnani STT.
 *
 * Gnani's server VAD closes a sentence after only `x-min-silence-ms` (~300-400 ms) of silence and every transcript
 * it sends is final. Forwarded straight through, a short breath mid-sentence ("मुझे कल… सुबह 9 बजे का अपॉइंटमेंट
 * चाहिए", "book me for tomorrow… at 9 pm") became TWO turns: the agent started answering the first half, the caller
 * carried on, the agent was cut off and then answered the second half separately.
 *
 * This gives Gnani calls the same end-of-turn rule as Deepgram calls: the turn ends after the caller has been
 * silent for `endpointingMs + endpointHoldMs(text)` — ~0.55 s after a finished sentence, ~0.95 s when it is unclear,
 * ~1.8 s when it trails off ("…and", "…कि"). Silence is measured on the caller's own audio (local VAD), because
 * Gnani's text arrives 0.5-1 s after the words end and its own speech_start for the next sentence later still
 * (both measured live, scripts/gnani-turn-taking-check.ts). If the caller starts talking again, the turn stays open
 * and the next sentence is joined to it.
 */

/** What the caller's audio says right now (from lib/audio/vad.ts). Optional: without it, Gnani's timing is used. */
export interface CallerVoice {
  /** Milliseconds of the current uninterrupted run of caller speech (0 when silent). */
  talkingMs(): number;
  /** Milliseconds since the caller last made speech sound, or null if they haven't been heard yet. */
  silenceMs(): number | null;
}

/** Sustained speech that counts as "talking again" (longer than a click or a breath). */
export const RESUME_SPEECH_MS = 100;

export class GnaniTurnAssembler {
  private segments: string[] = [];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private resumedAt = 0;

  constructor(
    /** Fires with the caller's whole turn (isFinal=true), or the growing text so far (isFinal=false). */
    private readonly emit: (text: string, isFinal: boolean) => void,
    /** Silence Gnani already waited before sending the sentence (its x-min-silence-ms). */
    private readonly gnaniSilenceMs: number,
    private readonly voice?: CallerVoice,
    private readonly resumeFallbackMs = CONFIG.stt.gnaniResumeFallbackMs,
    /** Never hold a turn longer than this after the caller resumed, even if they keep talking. */
    private readonly maxResumeWaitMs = 10_000,
    /** Fires when a hold starts: the turn may be complete (see LiveSttOptions.onEndOfTurnCandidate). */
    private readonly onCandidate?: (text: string) => void,
  ) {}

  get hasPending(): boolean {
    return this.segments.length > 0;
  }

  /** Total caller silence that ends a turn ending in `text` — the same rule as the Deepgram path. */
  targetSilenceMs(text: string): number {
    return CONFIG.stt.endpointingMs + endpointHoldMs(text);
  }

  /** How much longer to wait, given how long the caller has already been quiet. */
  holdFor(text: string): number {
    const quietSoFar = this.voice?.silenceMs() ?? this.gnaniSilenceMs;
    return Math.max(0, this.targetSilenceMs(text) - quietSoFar);
  }

  /** A sentence from Gnani. */
  segment(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.clearTimers();
    this.segments.push(t);
    const joined = this.segments.join(" ");
    // By the time Gnani's text arrives the caller may already be talking again: the sentence isn't over.
    if ((this.voice?.talkingMs() ?? 0) >= RESUME_SPEECH_MS) {
      this.emit(joined, false);
      this.speechStarted();
      return;
    }
    const hold = this.holdFor(joined);
    if (hold === 0) {
      this.flush();
      return;
    }
    // Lets the call handler see the words now (barge-in decisions while the agent talks) without starting a turn.
    this.emit(joined, false);
    this.onCandidate?.(joined);
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      // Speech just started as the hold ran out: don't cut the caller off mid-word.
      if ((this.voice?.talkingMs() ?? 0) > 0) this.speechStarted();
      else this.flush();
    }, hold);
  }

  /** The caller started talking again (Gnani's speech_start, or the local VAD). */
  speechStarted(): void {
    if (this.segments.length === 0) return;
    // Still mid-sentence: wait for the next sentence instead of ending the turn.
    this.clearTimers();
    this.resumedAt = Date.now();
    this.armResumeFallback();
  }

  /** No new sentence came: end the turn, unless the caller is still talking (then Gnani's text is on its way). */
  private armResumeFallback(): void {
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if ((this.voice?.talkingMs() ?? 0) > 0 && Date.now() - this.resumedAt < this.maxResumeWaitMs) this.armResumeFallback();
      else this.flush();
    }, this.resumeFallbackMs);
  }

  /** Ends the turn now with whatever has been said. */
  flush(): void {
    this.clearTimers();
    if (this.segments.length === 0) return;
    const text = this.segments.join(" ");
    this.segments = [];
    this.emit(text, true);
  }

  close(): void {
    this.clearTimers();
    this.segments = [];
  }

  private clearTimers(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.holdTimer = null;
    this.resumeTimer = null;
  }
}
