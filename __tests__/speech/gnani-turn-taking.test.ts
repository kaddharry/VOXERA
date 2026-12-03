/**
 * Gnani turn-taking: how a caller's pauses become turns.
 *
 * Gnani's VAD closes a sentence after ~400 ms of silence and sends it as final. Before GnaniTurnAssembler each of
 * those went straight to the call handler as a whole turn, so a breath mid-sentence made the agent start answering
 * half a sentence, get cut off, and then answer the other half separately.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GnaniTurnAssembler } from "../../lib/speech/gnani-turns";
import { GnaniLiveSttWrapper } from "../../lib/speech/gnani-adapter";
import { CONFIG } from "../../lib/config";

const SILENCE = 400; // Gnani's x-min-silence-ms on an 8 kHz phone call
/** Deepgram-equivalent total silence that ends a turn. */
const target = (kind: "complete" | "uncertain" | "incomplete") =>
  CONFIG.stt.endpointingMs + { complete: CONFIG.stt.completeHoldMs, uncertain: CONFIG.stt.uncertainHoldMs, incomplete: CONFIG.stt.incompleteHoldMs }[kind];

/** A fake caller: `quietFor` ms of silence so far (null = never heard), `talking` ms of current speech. */
function harness(opts: { withVoice?: boolean } = { withVoice: true }) {
  const finals: string[] = [];
  const partials: string[] = [];
  const caller = { talking: 0, quietSince: 0 as number | null };
  const voice = { talkingMs: () => caller.talking, silenceMs: () => (caller.quietSince === null ? null : Date.now() - caller.quietSince) };
  const a = new GnaniTurnAssembler((text, isFinal) => (isFinal ? finals : partials).push(text), SILENCE, opts.withVoice ? voice : undefined);
  /** The caller stopped `ms` ago (Gnani's text typically lands 0.5-1 s after the words end). */
  const stoppedAgo = (ms: number) => { caller.talking = 0; caller.quietSince = Date.now() - ms; };
  const startsTalking = () => { caller.talking = 200; caller.quietSince = Date.now(); };
  return { a, finals, partials, stoppedAgo, startsTalking, caller };
}

describe("GnaniTurnAssembler — pauses inside one sentence", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a finished sentence ends the turn as soon as Gnani's text lands (Gnani's own delay already covers the wait)", () => {
    const { a, finals, stoppedAgo } = harness();
    stoppedAgo(700);
    a.segment("I need an appointment for tomorrow at 9 pm.");
    expect(finals).toEqual(["I need an appointment for tomorrow at 9 pm."]);
  });

  it("uses the same total silence as the Deepgram path: ~0.55 s done, ~0.95 s unclear, ~1.8 s trailing off", () => {
    const { a, stoppedAgo } = harness();
    stoppedAgo(500);
    expect(a.holdFor("What are your visiting hours?")).toBe(target("complete") - 500);
    expect(a.holdFor("मुझे अपॉइंटमेंट चाहिए।")).toBe(target("complete") - 500);
    expect(a.holdFor("my knee is swollen")).toBe(target("uncertain") - 500);
    expect(a.holdFor("I was wondering about my surgery and")).toBe(target("incomplete") - 500);
    expect(a.holdFor("मुझे दर्द है और")).toBe(target("incomplete") - 500);
  });

  it("pause, then carry on: ONE turn with both halves, not two", () => {
    const { a, finals, partials, stoppedAgo, startsTalking } = harness();
    stoppedAgo(600);
    a.segment("I need to book an appointment for");
    expect(finals).toEqual([]);
    expect(partials).toEqual(["I need to book an appointment for"]);
    vi.advanceTimersByTime(300);
    startsTalking(); // the local VAD hears the caller again
    a.speechStarted();
    vi.advanceTimersByTime(1500);
    stoppedAgo(600);
    a.segment("tomorrow at 9 pm.");
    expect(finals).toEqual(["I need to book an appointment for tomorrow at 9 pm."]);
  });

  it("caller already talking again when Gnani's text arrives: the turn stays open", () => {
    const { a, finals, startsTalking, stoppedAgo } = harness();
    startsTalking();
    a.segment("mujhe kal ke liye appointment chahiye.");
    vi.advanceTimersByTime(CONFIG.stt.gnaniResumeFallbackMs + 500); // still talking: keeps waiting
    expect(finals).toEqual([]);
    stoppedAgo(600);
    a.segment("subah nau baje.");
    expect(finals).toEqual(["mujhe kal ke liye appointment chahiye. subah nau baje."]);
  });

  it("speech starting just as the hold runs out doesn't cut the caller off mid-word", () => {
    const { a, finals, stoppedAgo, caller } = harness();
    stoppedAgo(500);
    a.segment("my knee is swollen");
    vi.advanceTimersByTime(target("uncertain") - 520);
    caller.talking = 20; // first frames of new speech
    vi.advanceTimersByTime(40);
    expect(finals).toEqual([]);
    stoppedAgo(600);
    a.segment("and it hurts a lot.");
    expect(finals).toEqual(["my knee is swollen and it hurts a lot."]);
  });

  it("an unfinished sentence still ends the turn if the caller really stopped", () => {
    const { a, finals, stoppedAgo } = harness();
    stoppedAgo(600);
    a.segment("so the thing is,");
    vi.advanceTimersByTime(target("incomplete") - 600 - 10);
    expect(finals).toEqual([]);
    vi.advanceTimersByTime(20);
    expect(finals).toEqual(["so the thing is,"]);
  });

  it("a breath or cough (speech_start, no words, caller quiet again): the turn still ends", () => {
    const { a, finals, stoppedAgo } = harness();
    stoppedAgo(600);
    a.segment("book me with Dr. Rao");
    a.speechStarted();
    vi.advanceTimersByTime(CONFIG.stt.gnaniResumeFallbackMs - 10);
    expect(finals).toEqual([]);
    vi.advanceTimersByTime(20);
    expect(finals).toEqual(["book me with Dr. Rao"]);
  });

  it("speech_start with nothing buffered is a no-op (the start of a fresh turn)", () => {
    const { a, finals, partials } = harness();
    a.speechStarted();
    vi.advanceTimersByTime(5000);
    expect(finals).toEqual([]);
    expect(partials).toEqual([]);
  });

  it("three fragments with two pauses (Hinglish) still make one turn", () => {
    const { a, finals, stoppedAgo } = harness();
    stoppedAgo(600);
    a.segment("mujhe kal");
    a.speechStarted();
    a.segment("subah nau baje ka");
    a.speechStarted();
    stoppedAgo(700);
    a.segment("appointment chahiye.");
    expect(finals).toEqual(["mujhe kal subah nau baje ka appointment chahiye."]);
  });

  it("two separate questions with a real gap between them stay two turns", () => {
    const { a, finals, stoppedAgo } = harness();
    stoppedAgo(700);
    a.segment("What time do you open?");
    vi.advanceTimersByTime(4000);
    stoppedAgo(700);
    a.segment("And do I need to bring anything?");
    expect(finals).toEqual(["What time do you open?", "And do I need to bring anything?"]);
  });

  it("without local audio (VAD hasn't heard the caller) it falls back to Gnani's own silence", () => {
    const { a, finals } = harness({ withVoice: false });
    expect(a.holdFor("my knee is swollen")).toBe(target("uncertain") - SILENCE);
    a.segment("my knee is swollen");
    vi.advanceTimersByTime(target("uncertain") - SILENCE + 10);
    expect(finals).toEqual(["my knee is swollen"]);
  });

  it("close() drops anything buffered (call over) and never fires later", () => {
    const { a, finals, stoppedAgo } = harness();
    stoppedAgo(600);
    a.segment("I wanted to ask about");
    a.close();
    vi.advanceTimersByTime(10_000);
    expect(finals).toEqual([]);
  });
});

describe("GnaniLiveSttWrapper — Gnani server messages → turns", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function wrapper() {
    const calls: Array<[string, boolean]> = [];
    const speechStarts = vi.fn();
    const w = new GnaniLiveSttWrapper({ sampleRate: 8000, language: "hi-en", onTranscript: (t, f) => calls.push([t, f]), onSpeechStarted: speechStarts });
    return { w, finals: () => calls.filter(([, f]) => f).map(([t]) => t), calls, speechStarts };
  }

  it("transcript, speech_start, transcript → a single final turn", () => {
    const { w, finals, speechStarts } = wrapper();
    w.handleMessage({ type: "transcript", text: "I need the appointment for tomorrow" });
    w.handleMessage({ type: "speech_start" });
    w.handleMessage({ type: "transcript", text: "at 9 pm please." });
    vi.advanceTimersByTime(1000);
    expect(finals()).toEqual(["I need the appointment for tomorrow at 9 pm please."]);
    expect(speechStarts).toHaveBeenCalledTimes(1); // barge-in signal still reaches the call handler
  });

  it("the first half is offered as a non-final (so a talking agent can still be interrupted), never as a turn", () => {
    const { w, calls } = wrapper();
    w.handleMessage({ type: "transcript", text: "wait I wanted to say" });
    expect(calls).toEqual([["wait I wanted to say", false]]);
  });

  it("the caller's own audio keeps the turn open: speech heard after the first half joins it", () => {
    const { w, finals } = wrapper();
    // ~20 ms frames of loud, voice-like 8 kHz PCM (alternating ±5000 every 10 samples).
    const voiced = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) voiced.writeInt16LE(Math.floor(i / 10) % 2 ? -5000 : 5000, i * 2);
    const quiet = Buffer.alloc(320);
    for (let i = 0; i < 40; i++) w.noteAudio(voiced); // the first half
    for (let i = 0; i < 30; i++) { w.noteAudio(quiet); vi.advanceTimersByTime(20); } // 600 ms pause
    w.handleMessage({ type: "transcript", text: "book me with Dr. Rao" });
    for (let i = 0; i < 40; i++) { w.noteAudio(voiced); vi.advanceTimersByTime(20); } // talking again
    for (let i = 0; i < 30; i++) { w.noteAudio(quiet); vi.advanceTimersByTime(20); } // done; Gnani's text is on its way
    expect(finals()).toEqual([]);
    w.handleMessage({ type: "transcript", text: "on Friday morning." });
    for (let i = 0; i < 50; i++) { w.noteAudio(quiet); vi.advanceTimersByTime(20); }
    expect(finals()).toEqual(["book me with Dr. Rao on Friday morning."]);
  });

  it("empty transcripts and info messages are ignored", () => {
    const { w, calls } = wrapper();
    w.handleMessage({ type: "transcript", text: "   " });
    w.handleMessage({ type: "connected" });
    w.handleMessage({ type: "processing" });
    vi.advanceTimersByTime(5000);
    expect(calls).toEqual([]);
  });
});
