/**
 * The "talk to my agent" drawer (lib/testagent/stream-handler.ts) must take turns exactly like a phone call
 * (lib/telephony/stream-handler.ts, __tests__/telephony/streaming-barge-in.test.ts):
 *  - preemptive turns: the reply starts on the STT's end-of-turn candidate, is held until the final transcript
 *    confirms the same words, and is thrown away (unsaid) when the caller carried on;
 *  - clauses stream to TTS one by one as the model produces them;
 *  - a barge-in keeps only what the browser had actually PLAYED of the reply.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CONFIG } from "../../lib/config";

vi.mock("../../lib/deepgram/client", () => ({ getDeepgram: vi.fn() }));
vi.mock("../../lib/db/supabase", () => ({
  supabase: { from: vi.fn(() => ({ select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), single: vi.fn().mockResolvedValue({ data: null, error: null }) })) },
  isSupabaseHealthy: vi.fn().mockReturnValue(true),
  recordSupabaseSuccess: vi.fn(),
  recordSupabaseFailure: vi.fn(),
}));
vi.mock("../../lib/db/agents", () => ({ getAgentWithTenant: vi.fn().mockResolvedValue(null) }));
vi.mock("../../lib/db/agent-cache", () => ({ getAgentWithTenantCached: vi.fn(), getPatientCallContextCached: vi.fn() }));
vi.mock("../../lib/knowledge/inline", () => ({ getInlineKnowledgeBase: vi.fn() }));
vi.mock("../../lib/learning", () => ({ learnFromCall: vi.fn(), getLearningContext: vi.fn() }));
vi.mock("../../lib/realtime/emitter", () => ({ emitSessionEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/bootstrap", () => ({ DEMO: { clientId: "demo-client", userId: "demo-user" }, ensureSeeded: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/speech/resolve", () => ({ resolveSpeechConfig: vi.fn().mockResolvedValue({ provider: "deepgram", language: "en-IN" }) }));
vi.mock("../../lib/agent/transcript-language", () => ({ normalizeTranscript: vi.fn(async (t: string) => t) }));
vi.mock("../../lib/agent/deferred-bookings", () => ({ finishCallBookings: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/agent/background-actions", () => ({
  onActionSettled: vi.fn(() => () => {}),
  pendingAnnouncements: vi.fn(() => []),
  markAnnounced: vi.fn(),
  clearActions: vi.fn(),
}));
vi.mock("../../lib/deepgram/tts", () => ({
  synthesize: vi.fn(),
  synthesizeLinear16: vi.fn().mockResolvedValue(Buffer.alloc(0)),
  resolveVoiceModel: vi.fn().mockReturnValue("aura-asteria-en"),
  getClientVoiceSettings: vi.fn().mockResolvedValue(null),
}));

let onTranscript: ((text: string, isFinal: boolean) => void) | null = null;
let onCandidate: ((text: string) => void) | null = null;
vi.mock("../../lib/deepgram/live", () => ({
  endpointHoldMs: () => 250,
  DeepgramLiveWrapper: vi.fn().mockImplementation(function (this: any, cb: any, opts: any) {
    onTranscript = cb;
    onCandidate = opts?.onEndOfTurnCandidate ?? null;
    this.connect = vi.fn().mockResolvedValue(undefined);
    this.sendAudio = vi.fn();
    this.close = vi.fn();
    this.getState = vi.fn().mockReturnValue("connected");
  }),
}));

const speak: any[] = [];
vi.mock("../../lib/deepgram/tts-stream", () => ({
  DeepgramSpeakStream: vi.fn().mockImplementation(function (this: any, _opts: any, cb: (b: Buffer) => void) {
    let handler = cb;
    let segmentDone: (() => void) | undefined;
    this.connect = vi.fn().mockResolvedValue(undefined);
    this.sendText = vi.fn();
    this.flush = vi.fn();
    this.clear = vi.fn();
    this.close = vi.fn();
    this.setAudioHandler = vi.fn((h: (b: Buffer) => void) => { handler = h; });
    this.setSegmentDoneHandler = vi.fn((h: () => void) => { segmentDone = h; });
    this.emitAudio = (b: Buffer) => handler(b);
    this.finishSegment = () => segmentDone?.();
    speak.push(this);
  }),
}));

const handleTurnMock = vi.fn();
const recordInterruptedReplyMock = vi.fn().mockResolvedValue(undefined);
vi.mock("../../lib/agent/orchestrator", () => ({
  handleTurn: (...a: any[]) => handleTurnMock(...a),
  announceGreeting: vi.fn().mockResolvedValue(undefined),
  recordInterruptedReply: (...a: any[]) => recordInterruptedReplyMock(...a),
}));

function makeWs() {
  const listeners: Record<string, Array<(...a: any[]) => void>> = {};
  return {
    on: vi.fn((e: string, cb: (...a: any[]) => void) => { (listeners[e] ||= []).push(cb); }),
    send: vi.fn(),
    close: vi.fn(),
    readyState: 1,
    listeners,
  } as any;
}
const sent = (ws: any) => ws.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
const control = (ws: any, payload: object) => ws.listeners.message[0](Buffer.from(JSON.stringify(payload)), false);
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };
/** 24 kHz PCM16: 48 bytes per ms. */
const audioMs = (ms: number) => Buffer.alloc(ms * 48);

/** handleTurn stand-in: streams `clauses`, waiting for the commit gate before saving like the real one. */
function streamingTurn(clauses: string[], opts?: { hold?: Promise<void> }) {
  const calls: { committed?: boolean }[] = [];
  handleTurnMock.mockImplementation(async (_input: any, o: any) => {
    const call: { committed?: boolean } = {};
    calls.push(call);
    for (const c of clauses) {
      if (o.abortSignal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      o.onReplyChunk(c);
      await tick();
    }
    if (opts?.hold) await opts.hold;
    if (o.commitGate) {
      const ok = await o.commitGate;
      if (!ok) throw Object.assign(new Error("Speculative turn discarded"), { name: "AbortError" });
    }
    call.committed = true;
    return { reply: clauses.join(" "), trace: { emotion: { current: { label: "neutral" } }, timings: {} } };
  });
  return calls;
}

async function makeHandler() {
  const { TestAgentStreamHandler } = await import("../../lib/testagent/stream-handler");
  const ws = makeWs();
  const handler = new TestAgentStreamHandler({ ws, clientId: "c1" });
  await settle();
  return { handler, ws, stream: () => speak[speak.length - 1] };
}

beforeEach(() => {
  speak.length = 0;
  handleTurnMock.mockReset();
  recordInterruptedReplyMock.mockClear();
  onTranscript = null;
  onCandidate = null;
});

describe("drawer: preemptive turns (same as phone calls)", () => {
  it("prepares the reply during the end-of-turn wait and speaks it the moment the turn is confirmed", async () => {
    const calls = streamingTurn(["Sure, 9 pm tomorrow works.", "You're booked."]);
    const { ws, stream } = await makeHandler();
    expect(onCandidate).toBeTypeOf("function");

    onCandidate!("book me for tomorrow at 9 pm");
    await settle();
    // Generated, but nothing spoken and no turn started on screen yet.
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
    expect(stream().sendText).not.toHaveBeenCalled();
    expect(sent(ws).some((m: any) => m.type === "turn_start")).toBe(false);

    onTranscript!("Book me for tomorrow at 9 PM.", true);
    await settle();
    // No second LLM call: the prepared reply is released.
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
    expect(stream().sendText.mock.calls.map((c: any[]) => c[0])).toEqual(["Sure, 9 pm tomorrow works.", "You're booked."]);
    expect(calls[0].committed).toBe(true);
    const types = sent(ws).map((m: any) => m.type);
    expect(types).toContain("turn_start");
    expect(types).toContain("reply_text");
  });

  it("throws the prepared reply away when the caller carried on, and answers the whole sentence", async () => {
    const calls = streamingTurn(["Okay."]);
    const { stream } = await makeHandler();

    onCandidate!("book me for tomorrow");
    await settle();
    onTranscript!("book me for tomorrow at 9 pm", true);
    await settle();

    expect(handleTurnMock).toHaveBeenCalledTimes(2);
    expect(handleTurnMock.mock.calls[1][0].transcript).toBe("book me for tomorrow at 9 pm");
    expect(calls[0].committed).toBeUndefined(); // the speculative one saved nothing
    expect(calls[1].committed).toBe(true);
    expect(stream().sendText).toHaveBeenCalledTimes(1);
  });

  it("does not speculate on 'umm' or while the agent is talking", async () => {
    streamingTurn(["One.", "Two."], { hold: new Promise(() => {}) });
    const { stream } = await makeHandler();
    onCandidate!("umm");
    await settle();
    expect(handleTurnMock).not.toHaveBeenCalled();

    onTranscript!("what time do you open", true);
    await settle();
    stream().emitAudio(audioMs(100));
    onCandidate!("and on sunday");
    await settle();
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
  });
});

describe("drawer: barge-in remembers only what was heard", () => {
  it("uses the browser's playback position to keep the heard part", async () => {
    streamingTurn(["Alex, before I get to that,", "your leg is swollen. Is it worse than yesterday?"], { hold: new Promise(() => {}) });
    const { ws, stream } = await makeHandler();
    onTranscript!("I booked it", true);
    await settle();

    const s = stream();
    s.emitAudio(audioMs(1000));
    s.finishSegment();
    s.emitAudio(audioMs(2000));
    const turnId = sent(ws).find((m: any) => m.type === "reply_audio_chunk").turnId;

    // The caller cut in after 1.5 s: all of clause 1 and a quarter of clause 2. The browser's VAD pauses the agent;
    // the caller's words confirm it was a real interruption.
    control(ws, { type: "barge_in", turnId, playedMs: 1500 });
    await settle();
    expect(s.clear).toHaveBeenCalled();
    expect(recordInterruptedReplyMock).not.toHaveBeenCalled();
    onTranscript!("sorry, one more question", false);
    await settle();

    expect(recordInterruptedReplyMock).toHaveBeenCalledTimes(1);
    const arg = recordInterruptedReplyMock.mock.calls[0][0];
    expect(arg.partialText).toBe("Alex, before I get to that, your leg");
    expect(arg.unheardText).toBe("is swollen. Is it worse than yesterday?");
    expect(s.clear).toHaveBeenCalled();
  });

  it("ignores playback reports for another turn and records nothing if nothing played", async () => {
    streamingTurn(["Hello there."], { hold: new Promise(() => {}) });
    const { ws, stream } = await makeHandler();
    onTranscript!("hi", true);
    await settle();
    stream().emitAudio(audioMs(800));
    control(ws, { type: "playback", turnId: "someone-else", playedMs: 800 });
    control(ws, { type: "barge_in" });
    onTranscript!("wait, one more thing", false);
    await settle();
    expect(recordInterruptedReplyMock).not.toHaveBeenCalled();
  });
});

describe("drawer: caller carries on while the agent is still preparing (same rule as calls)", () => {
  it("drops the half-made reply after sustained speech and answers both halves as one sentence", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    handleTurnMock.mockImplementationOnce(async (_input: any, o: any) => {
      await hold; // still thinking when the caller resumes
      if (o.abortSignal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return { reply: "x", trace: { emotion: { current: { label: "neutral" } }, timings: {} } };
    });
    streamingTurn(["Got it, the pain came back after lunch."]);
    // first call uses the Once implementation above; later calls the streaming one
    const { ws, stream } = await makeHandler();
    onTranscript!("I took the tablets this morning", true);
    await settle();
    expect(handleTurnMock).toHaveBeenCalledTimes(1);

    // 800 ms of loud speech (100 ms browser chunks) while the reply is still being prepared
    const loud = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) loud.writeInt16LE(i % 2 ? 6000 : -6000, i * 2);
    for (let i = 0; i < 8; i++) ws.listeners.message[0](loud, true);
    expect(handleTurnMock.mock.calls[0][1].abortSignal.aborted).toBe(true);
    release();
    await settle();

    onTranscript!("but the pain came back after lunch", true);
    await settle();
    expect(handleTurnMock).toHaveBeenCalledTimes(2);
    expect(handleTurnMock.mock.calls[1][0].transcript).toBe("I took the tablets this morning but the pain came back after lunch");
    expect(stream().sendText).toHaveBeenCalledTimes(1);
  });
});

describe("drawer: a barge-in is confirmed by the caller's words before the reply is dropped", () => {
  const original = CONFIG.vad.bargeInConfirmMs;
  beforeEach(() => { (CONFIG.vad as { bargeInConfirmMs: number }).bargeInConfirmMs = 60; });
  afterEach(() => { (CONFIG.vad as { bargeInConfirmMs: number }).bargeInConfirmMs = original; });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("the agent's own voice misheard ('ਪਾਈਦੀ।') pauses it, then it carries on from the cut sentence", async () => {
    streamingTurn(["Dr. Mehta is free tomorrow at 9 am,", "9:40 am or 10 am."], { hold: new Promise(() => {}) });
    const { ws, stream } = await makeHandler();
    onTranscript!("which times are free tomorrow", true);
    await settle();
    const s = stream();
    s.emitAudio(audioMs(1000));
    s.finishSegment();
    s.emitAudio(audioMs(800));
    const turnId = sent(ws).find((m: any) => m.type === "reply_audio_chunk").turnId;

    control(ws, { type: "barge_in", turnId, playedMs: 1200 }); // into the second clause
    await settle();
    expect(s.clear).toHaveBeenCalledTimes(1);
    onTranscript!("ਪਾਈਦੀ।", true); // echo, misheard
    await wait(120);

    expect(handleTurnMock).toHaveBeenCalledTimes(1); // the echo is not a new turn
    expect(recordInterruptedReplyMock).not.toHaveBeenCalled();
    // Said again from the start of the clause that was cut.
    expect(s.sendText.mock.calls.map((c: any[]) => c[0])).toEqual(["Dr. Mehta is free tomorrow at 9 am,", "9:40 am or 10 am.", "9:40 am or 10 am."]);
  });

  it("an answer that arrives while paused (after 'let me check the calendar') is spoken once it carries on", async () => {
    let finishTool!: () => void;
    const tool = new Promise<void>((r) => { finishTool = r; });
    handleTurnMock.mockImplementation(async (_input: any, o: any) => {
      o.onReplyChunk("One moment, let me check the calendar.");
      await tool;
      o.onReplyChunk("He is free at 9 am and 10 am.");
      return { reply: "x", trace: { emotion: { current: { label: "neutral" } }, timings: {} } };
    });
    const { ws, stream } = await makeHandler();
    onTranscript!("which times are free tomorrow", true);
    await settle();
    const s = stream();
    s.emitAudio(audioMs(1500));
    s.finishSegment();
    const turnId = sent(ws).find((m: any) => m.type === "reply_audio_chunk").turnId;
    control(ws, { type: "barge_in", turnId, playedMs: 1500 }); // echo of the filler
    finishTool();
    await settle();
    expect(s.sendText).toHaveBeenCalledTimes(1); // held while paused
    await wait(120);
    expect(s.sendText.mock.calls.map((c: any[]) => c[0])).toEqual(["One moment, let me check the calendar.", "He is free at 9 am and 10 am."]);
    expect(recordInterruptedReplyMock).not.toHaveBeenCalled();
  });

  it("real words still interrupt, even just after it carried on", async () => {
    streamingTurn(["First part.", "Second part is long."], { hold: new Promise(() => {}) });
    const { ws, stream } = await makeHandler();
    onTranscript!("tell me", true);
    await settle();
    const s = stream();
    s.emitAudio(audioMs(1000));
    const turnId = sent(ws).find((m: any) => m.type === "reply_audio_chunk").turnId;
    control(ws, { type: "barge_in", turnId, playedMs: 500 });
    await wait(120); // nothing said: carries on
    s.emitAudio(audioMs(500));
    onTranscript!("रुको", false); // a stop word on its own
    await settle();
    expect(handleTurnMock.mock.calls[0][1].abortSignal.aborted).toBe(true);
  });
});
