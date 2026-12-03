import { CONFIG } from "../config";

/**
 * "The caller paused, the agent started answering, the caller carried on."
 *
 * A pause mid-sentence ("book me for tomorrow… at 9 pm") ends the caller's turn, the agent starts replying to the
 * first half, the caller keeps talking and interrupts it, and the second half used to be answered on its own: two
 * separate replies, the first cut off. When the interruption comes within `windowMs` of the turn starting, it is a
 * continuation, not a new request: the interrupted half is remembered here and put in front of the next sentence.
 *
 * Shared by the phone (lib/telephony/stream-handler.ts) and browser (lib/testagent/stream-handler.ts) handlers.
 */
export class TurnContinuation {
  private stash: { text: string; at: number } | null = null;

  constructor(
    private readonly windowMs = CONFIG.stt.continuationWindowMs,
    private readonly keepMs = CONFIG.stt.continuationKeepMs,
  ) {}

  /** Called on barge-in with the sentence the interrupted turn was answering and when that turn started. */
  onBargeIn(turnText: string, turnStartedAt: number, now = Date.now()): void {
    const text = turnText.trim();
    this.stash = text && turnStartedAt > 0 && now - turnStartedAt <= this.windowMs ? { text, at: now } : null;
  }

  /** The caller's next full sentence: returns what to answer (both halves when it continues the last one). */
  take(text: string, now = Date.now()): { text: string; merged: boolean } {
    const prev = this.stash;
    this.stash = null;
    if (!prev || now - prev.at > this.keepMs) return { text, merged: false };
    return { text: `${prev.text} ${text.trim()}`, merged: true };
  }

  get pending(): string | null {
    return this.stash?.text ?? null;
  }

  clear(): void {
    this.stash = null;
  }
}
