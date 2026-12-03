/**
 * Preemptive ("speculative") turns, shared by the phone call handler (lib/telephony/stream-handler.ts) and the
 * browser "talk to my agent" handler (lib/testagent/stream-handler.ts) so both behave the same.
 *
 * The STT knows a caller MAY be done the moment they pause (LiveSttOptions.onEndOfTurnCandidate), but only
 * declares the turn over after an end-of-turn silence (0.25-1.5 s more). Instead of idling through that wait, the
 * handler starts the turn right away in a speculative TurnSlot:
 *   - the whole turn runs (context, memory search, emotion, the LLM streaming its first clauses) …
 *   - … but nothing is spoken and nothing is written: clauses are held here, and handleTurn holds every side
 *     effect and every tool call behind `gate` (HandleTurnOpts.commitGate).
 * When the final transcript arrives:
 *   - same words → `activate()`: the held clauses go to TTS at once and the rest streams live. The caller hears the
 *     answer as soon as the end-of-turn wait is over, often with the first sentence already generated.
 *   - different words (they carried on, or corrected themselves) → `discard()`: aborted, nothing was said or saved,
 *     and the real turn starts normally.
 * A normal (non-speculative) turn is a TurnSlot that is live from the start, so the handlers have one code path.
 */
export class TurnSlot {
  readonly abort = new AbortController();
  /** Resolves true when the turn is confirmed, false when discarded. Undefined for a turn that was live from the start. */
  readonly gate?: Promise<boolean>;
  private resolveGate?: (ok: boolean) => void;
  private held: string[] = [];
  private deliverFn?: (clause: string) => void;
  private onLive: Array<() => void> = [];
  private _live: boolean;
  private _discarded = false;
  /** Handler generation the turn belongs to; set when it goes live. */
  generation = 0;
  readonly startedAt = Date.now();

  private constructor(readonly text: string, live: boolean) {
    this._live = live;
    if (!live) this.gate = new Promise<boolean>((resolve) => { this.resolveGate = resolve; });
  }

  static live(text: string, generation: number): TurnSlot {
    const slot = new TurnSlot(text, true);
    slot.generation = generation;
    return slot;
  }

  static speculative(text: string): TurnSlot {
    return new TurnSlot(text, false);
  }

  get live(): boolean {
    return this._live;
  }

  get discarded(): boolean {
    return this._discarded;
  }

  get speculative(): boolean {
    return this.gate !== undefined;
  }

  /** Clauses produced before the turn went live (for tests and logs). */
  get heldCount(): number {
    return this.held.length;
  }

  /** Runs `fn` once the turn is live (now, if it already is). Used for output setup such as binding TTS audio. */
  whenLive(fn: () => void): void {
    if (this._discarded) return;
    if (this._live) fn();
    else this.onLive.push(fn);
  }

  /** Where clauses go once live. Held clauses are flushed through it in order. */
  setDeliver(fn: (clause: string) => void): void {
    this.deliverFn = fn;
    if (this._live) this.flush();
  }

  /** A clause from the model: spoken now if live, else held. */
  out(clause: string): void {
    if (this._discarded) return;
    if (this._live && this.deliverFn) this.deliverFn(clause);
    else this.held.push(clause);
  }

  /** The caller really did finish with this sentence: release the turn. */
  activate(generation: number): void {
    if (this._live || this._discarded) return;
    this.generation = generation;
    this._live = true;
    for (const fn of this.onLive.splice(0)) fn();
    this.flush();
    this.resolveGate?.(true);
  }

  /** The caller wasn't done (or the turn is no longer wanted): stop it, say nothing, save nothing. */
  discard(): void {
    if (this._live || this._discarded) return;
    this._discarded = true;
    this.held = [];
    this.onLive = [];
    this.resolveGate?.(false);
    this.abort.abort();
  }

  private flush(): void {
    if (!this.deliverFn) return;
    for (const clause of this.held.splice(0)) this.deliverFn(clause);
  }
}

/** Same words, ignoring case, punctuation and spacing ("book me at 9 pm." vs "Book me at 9 PM"). */
export function sameTurnText(a: string, b: string): boolean {
  const norm = (t: string) => t.toLowerCase().normalize("NFC").replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();
  return norm(a) === norm(b);
}
