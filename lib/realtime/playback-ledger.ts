/**
 * What the caller actually heard of the agent's reply, for barge-in.
 *
 * The reply is a queue of clauses: each goes to TTS, its audio is sent to the caller, and the caller's side plays
 * it some time later. On a barge-in the useful question is not "what did the model write" or "what did we send"
 * but "how far had playback got": the clauses fully played, and the words of the clause that was playing when the
 * caller cut in. That is what goes into the conversation memory (recordInterruptedReply), so the next reply knows
 * the caller never heard the rest — instead of repeating it, or assuming they heard an answer they didn't.
 *
 * Fed by both call handlers, the same way:
 *   clauseQueued(text) → the clause went to TTS
 *   audio(bytes)       → audio for the clause TTS is currently producing (clauses are synthesized in order)
 *   clauseDone()       → TTS finished that clause's audio (SpeakStreamHandle.setSegmentDoneHandler)
 *   played(ms)         → playback position in this reply's audio: Twilio marks on a phone call, the browser's own
 *                        report in the test drawer
 */
interface ClauseAudio {
  text: string;
  audioMs: number;
  done: boolean;
}

export interface HeardReply {
  /** Everything the caller heard (recordInterruptedReply marks it as cut off). Empty when nothing was heard. */
  text: string;
  /** Clauses (or the part of one) the caller never heard. */
  unheard: string;
  /** Audio played, in ms. */
  playedMs: number;
}

export class PlaybackLedger {
  private clauses: ClauseAudio[] = [];
  private playedMs = 0;

  /** @param bytesPerMs PCM16 mono: sampleRate * 2 / 1000 (16 at 8 kHz, 48 at 24 kHz). */
  constructor(private readonly bytesPerMs: number) {}

  reset(): void {
    this.clauses = [];
    this.playedMs = 0;
  }

  clauseQueued(text: string): void {
    this.clauses.push({ text, audioMs: 0, done: false });
  }

  audio(bytes: number): void {
    const cur = this.clauses.find((c) => !c.done);
    if (cur) cur.audioMs += bytes / this.bytesPerMs;
  }

  clauseDone(): void {
    const cur = this.clauses.find((c) => !c.done);
    if (cur) cur.done = true;
  }

  /** Total audio (ms) produced for this reply so far — the playback position a marker sent now stands for. */
  get sentMs(): number {
    return this.clauses.reduce((sum, c) => sum + c.audioMs, 0);
  }

  played(ms: number): void {
    if (ms > this.playedMs) this.playedMs = Math.min(ms, this.sentMs);
  }

  /** Every clause is fully synthesized and played: nothing of this reply is left to interrupt. */
  get finished(): boolean {
    return this.clauses.length > 0 && this.clauses.every((c) => c.done) && this.playedMs >= this.sentMs - 1;
  }

  get queued(): number {
    return this.clauses.length;
  }

  /** The clauses from the first one not fully played, whole: what to say again when an interruption turns out to
   * have been nothing (echo, a cough) — restarted from the start of the clause that was cut, not mid-sentence. */
  remaining(): string[] {
    let start = 0;
    for (let i = 0; i < this.clauses.length; i++) {
      const c = this.clauses[i];
      const end = start + c.audioMs;
      if (!(c.done && c.audioMs > 0 && end <= this.playedMs + 1)) return this.clauses.slice(i).map((x) => x.text);
      start = end;
    }
    return [];
  }

  heard(): HeardReply {
    const heardParts: string[] = [];
    const unheardParts: string[] = [];
    let start = 0;
    for (const c of this.clauses) {
      const end = start + c.audioMs;
      if (c.audioMs > 0 && end <= this.playedMs + 1) {
        heardParts.push(c.text);
      } else if (c.audioMs > 0 && start < this.playedMs) {
        // Cut in mid-clause: keep the words that had played (in proportion to the audio).
        const words = c.text.split(/\s+/).filter(Boolean);
        const n = Math.floor(words.length * ((this.playedMs - start) / c.audioMs));
        if (n > 0) heardParts.push(words.slice(0, n).join(" "));
        if (n < words.length) unheardParts.push(words.slice(n).join(" "));
      } else {
        unheardParts.push(c.text);
      }
      start = end;
    }
    return { text: heardParts.join(" ").trim(), unheard: unheardParts.join(" ").trim(), playedMs: Math.round(this.playedMs) };
  }
}
