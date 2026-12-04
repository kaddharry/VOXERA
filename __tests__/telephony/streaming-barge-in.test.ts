/**
 * Covers the two riskiest new behaviors from the latency overhaul's
 * telephony rewrite (lib/telephony/stream-handler.ts):
 *  1. Streamed clauses actually reach Twilio as small (~20ms) mulaw frames,
 *     not one buffered blob.
 *  2. A barge-in mid-turn cancels the in-flight LLM call, clears/closes the
 *     active Speak stream, and stale audio/clauses from that turn never
 *     reach Twilio afterward.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONFIG } from "../../lib/config";

vi.mock("../../lib/deepgram/client", () => ({ getDeepgram: vi.fn() }));

vi.mock("../../lib/db/supabase", () => ({
  supabase: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      then: vi.fn().mockImplementation((onfulfilled) => Promise.resolve({ data: null, error: null }).then(onfulfilled)),
    })),
  },
  isSupabaseHealthy: vi.fn().mockReturnValue(true),
  recordSupabaseSuccess: vi.fn(),
  recordSupabaseFailure: vi.fn(),
}));

vi.mock("../../lib/db/agents", () => ({ getAgentWithTenant: vi.fn().mockResolvedValue(null) }));

vi.mock("../../lib/telephony/call-coordination", () => ({
  CALL_SLOT_RENEW_EVERY_MS: 45_000,
  acquireCallSlot: vi.fn().mockResolvedValue({ acquired: true, alreadyHeld: true, active: 1, max: 10 }),
  renewCallSlot: vi.fn().mockResolvedValue(true),
  releaseCallSlot: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../lib/memory/stm", () => ({
  stm: { get: vi.fn().mockResolvedValue([]) },
}));

vi.mock("../../lib/deepgram/tts", () => ({
  synthesizeLinear16: vi.fn().mockResolvedValue(Buffer.alloc(0)),
  resolveVoiceModel: vi.fn().mockReturnValue("aura-asteria-en"),
  getClientVoiceSettings: vi.fn().mockResolvedValue(null),
}));

let capturedOnTranscript: ((text: string, isFinal: boolean) => void) | null = null;
let capturedOnCandidate: ((text: string) => void) | null = null;
vi.mock("../../lib/deepgram/live", () => ({
  DeepgramLiveWrapper: vi.fn().mockImplementation(function (this: any, onTranscript: any, opts: any) {
    capturedOnTranscript = onTranscript;
    capturedOnCandidate = opts?.onEndOfTurnCandidate ?? null;
    this.connect = vi.fn().mockResolvedValue(undefined);
    this.sendAudio = vi.fn();
    this.close = vi.fn();
    this.getState = vi.fn().mockReturnValue("connected");
  }),
}));

interface FakeSpeakStream {
  connect: ReturnType<typeof vi.fn>;
  sendText: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setAudioHandler: ReturnType<typeof vi.fn>;
  emitAudio: (buf: Buffer) => void;
  finishSegment: () => void;
}
const speakStreamInstances: FakeSpeakStream[] = [];
vi.mock("../../lib/deepgram/tts-stream", () => ({
  DeepgramSpeakStream: vi.fn().mockImplementation(function (this: any, _opts: any, onAudioChunk: (b: Buffer) => void) {
    let handler = onAudioChunk;
    this.connect = vi.fn().mockResolvedValue(undefined);
    this.sendText = vi.fn();
    this.flush = vi.fn();
    this.clear = vi.fn();
    this.close = vi.fn();
    this.setAudioHandler = vi.fn((cb: (b: Buffer) => void) => {
      handler = cb;
    });
    this.emitAudio = (buf: Buffer) => handler(buf);
    let segmentDone: (() => void) | undefined;
    this.setSegmentDoneHandler = vi.fn((cb: (() => void) | undefined) => {
      segmentDone = cb;
    });
    this.finishSegment = () => segmentDone?.();
    speakStreamInstances.push(this);
  }),
}));

const handleTurnMock = vi.fn();
const recordInterruptedReplyMock = vi.fn().mockResolvedValue(undefined);
vi.mock("../../lib/agent/orchestrator", () => ({
  handleTurn: (...args: any[]) => handleTurnMock(...args),
  recordInterruptedReply: (...args: any[]) => recordInterruptedReplyMock(...args),
  prewarmCallContext: () => undefined,
}));

function makeMockWs() {
  const listeners: Record<string, Array<(...args: any[]) => void>> = {};
  return {
    on: vi.fn((event: string, cb: (...args: any[]) => void) => {
      listeners[event] = listeners[event] || [];
      listeners[event].push(cb);
    }),
    send: vi.fn(),
    readyState: 1,
    listeners,
  } as any;
}

function sentMediaPayloads(mockWs: ReturnType<typeof makeMockWs>): string[] {
  return mockWs.send.mock.calls
    .map((c: any[]) => JSON.parse(c[0]))
    .filter((m: any) => m.event === "media")
    .map((m: any) => m.media.payload);
}

function sentEventTypes(mockWs: ReturnType<typeof makeMockWs>): string[] {
  return mockWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0]).event);
}

/**
 * A loud, speech-shaped 160-byte (20ms) mulaw frame — alternates between two
 * mulaw bytes that decode to +/-5000 PCM every `period` samples, giving it
 * both high RMS energy and a moderate, real-voice-like zero-crossing rate
 * (unlike a flat/constant-value frame, which is loud but has ZCR=0 — the
 * exact "loud but noise-shaped, not speech-shaped" case the barge-in ZCR
 * gate in lib/telephony/stream-handler.ts is meant to reject).
 */
function makeVoicedMulawFrame(period = 20): Buffer {
  const POS = 0xab; // mulaw encoding of PCM +5000
  const NEG = 0x2b; // mulaw encoding of PCM -5000
  const buf = Buffer.alloc(160);
  for (let i = 0; i < buf.length; i++) {
    buf[i] = Math.floor(i / period) % 2 === 0 ? POS : NEG;
  }
  return buf;
}

/** A loud but flat/constant mulaw frame — high RMS, zero-crossing-rate 0. */
function makeFlatLoudMulawFrame(): Buffer {
  return Buffer.alloc(160, 0x00);
}

async function startCall(mockWs: ReturnType<typeof makeMockWs>) {
  const { TelephonyStreamHandler } = await import("../../lib/telephony/stream-handler");
  new TelephonyStreamHandler({
    ws: mockWs,
    callSid: "test-call",
    clientId: "test-client",
    callerNumber: "+15551234567",
  });
  await new Promise((r) => setTimeout(r, 5));
  const onMessage = mockWs.listeners["message"][0];
  onMessage(Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "stream-1" } })));
  await new Promise((r) => setTimeout(r, 5)); // let setupVoiceForCall() resolve
  return onMessage;
}

describe("TelephonyStreamHandler — streaming TTS delivers Twilio-sized frames", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    speakStreamInstances.length = 0;
    capturedOnTranscript = null;
  });

  it("splits a Deepgram audio chunk into 160-byte mulaw frames sent as Twilio media events", async () => {
    handleTurnMock.mockImplementation(async (_input: any, opts: any) => {
      opts.onReplyChunk("Sure thing.");
      return { reply: "Sure thing.", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } };
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("book me a table", true);
    await new Promise((r) => setTimeout(r, 10));

    expect(speakStreamInstances).toHaveLength(1);
    // 640 bytes PCM -> 320 bytes mulaw -> two 160-byte Twilio frames.
    speakStreamInstances[0].emitAudio(Buffer.alloc(640));

    const payloads = sentMediaPayloads(mockWs);
    expect(payloads.length).toBe(2);
    for (const p of payloads) {
      expect(Buffer.from(p, "base64").length).toBe(160);
    }
  });

  it("reuses the same Speak connection across turns instead of reconnecting each time", async () => {
    handleTurnMock.mockImplementation(async (_input: any, opts: any) => {
      opts.onReplyChunk("Reply.");
      return { reply: "Reply.", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } };
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);
    // The "start" handler eagerly connects the stream — already 1 instance
    // before any turn happens.
    expect(speakStreamInstances).toHaveLength(1);
    const firstConnectCalls = speakStreamInstances[0].connect.mock.calls.length;

    capturedOnTranscript!("first turn", true);
    await new Promise((r) => setTimeout(r, 10));
    capturedOnTranscript!("second turn", true);
    await new Promise((r) => setTimeout(r, 10));

    // Still exactly one DeepgramSpeakStream ever constructed, and connect()
    // was never called again for the second turn.
    expect(speakStreamInstances).toHaveLength(1);
    expect(speakStreamInstances[0].connect.mock.calls.length).toBe(firstConnectCalls);
    expect(speakStreamInstances[0].close).not.toHaveBeenCalled();
    expect(speakStreamInstances[0].sendText).toHaveBeenCalledWith("Reply.");
    expect(speakStreamInstances[0].sendText.mock.calls.length).toBe(2);
    expect(speakStreamInstances[0].flush).toHaveBeenCalled();
  });
});

describe("TelephonyStreamHandler — barge-in cancels the in-flight turn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    speakStreamInstances.length = 0;
    capturedOnTranscript = null;
  });

  it("stops the agent as soon as the caller's words come through, even mid-word (interim transcript)", async () => {
    let capturedAbortSignal: AbortSignal | undefined;
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      capturedAbortSignal = opts.abortSignal;
      opts.onReplyChunk("Starting a long reply");
      return new Promise(() => {});
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));
    const stream = speakStreamInstances[0];

    capturedOnTranscript!("wait", false);

    expect(capturedAbortSignal?.aborted).toBe(true);
    expect(stream.clear).toHaveBeenCalled();
    expect(sentEventTypes(mockWs)).toContain("clear");
  });

  it("doesn't react to the caller talking when the agent is silent (no reply in flight or playing)", async () => {
    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("so the thing is", false);

    expect(sentEventTypes(mockWs)).not.toContain("clear");
    expect(handleTurnMock).not.toHaveBeenCalled();
  });

  it("still stops the agent while its reply is playing after generation finished (Twilio mark not yet echoed)", async () => {
    const turns: string[] = [];
    handleTurnMock.mockImplementation(async (input: any, opts: any) => {
      turns.push(input.transcript);
      opts.onReplyChunk("Here's a long answer.");
      return { reply: "Here's a long answer.", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } };
    });

    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);
    const marks = () => mockWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0])).filter((m: any) => m.event === "mark");

    capturedOnTranscript!("what should I eat", true);
    await new Promise((r) => setTimeout(r, 10));
    // Its audio reaches Twilio, which then plays it for several seconds.
    speakStreamInstances[0].emitAudio(Buffer.alloc(640));
    expect(marks()).toHaveLength(1);

    // The reply text is complete (handleTurn returned) but still audible:
    // the caller talking over it must stop it, not queue a second reply
    // behind it.
    capturedOnTranscript!("sorry I can't hear you", true);
    await new Promise((r) => setTimeout(r, 10));
    expect(sentEventTypes(mockWs)).toContain("clear");
    expect(turns).toEqual(["what should I eat", "sorry I can't hear you"]);

    // Once Twilio reports the reply has played, talking is a normal turn again.
    mockWs.send.mockClear();
    speakStreamInstances[0].emitAudio(Buffer.alloc(640));
    const name = marks()[0].mark.name;
    onMessage(Buffer.from(JSON.stringify({ event: "mark", streamSid: "stream-1", mark: { name } })));
    mockWs.send.mockClear();
    capturedOnTranscript!("thanks", true);
    await new Promise((r) => setTimeout(r, 10));
    expect(sentEventTypes(mockWs)).not.toContain("clear");
    expect(turns).toEqual(["what should I eat", "sorry I can't hear you", "thanks"]);
  });

  it("aborts the LLM call, clears+closes the speak stream, and drops stale audio after a barge-in", async () => {
    let capturedAbortSignal: AbortSignal | undefined;
    let resolveHandleTurn!: (v: any) => void;
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      capturedAbortSignal = opts.abortSignal;
      opts.onReplyChunk("Starting a long reply");
      return new Promise((resolve) => {
        resolveHandleTurn = resolve;
      });
    });

    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);

    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));

    expect(speakStreamInstances).toHaveLength(1);
    const stream = speakStreamInstances[0];

    // The caller talks over the agent.
    void onMessage;
    capturedOnTranscript!("hold on a second", false);

    expect(capturedAbortSignal?.aborted).toBe(true);
    expect(stream.clear).toHaveBeenCalled();
    // NOT closed — the connection is kept alive for the whole call so the
    // next turn doesn't pay another WS handshake; barge-in only clears
    // whatever was queued/in-flight for the interrupted turn.
    expect(stream.close).not.toHaveBeenCalled();
    expect(sentEventTypes(mockWs)).toContain("clear");

    // Audio arriving late from the now-stale stream must be dropped, not forwarded.
    mockWs.send.mockClear();
    stream.emitAudio(Buffer.alloc(640));
    expect(sentMediaPayloads(mockWs)).toHaveLength(0);

    // The still-pending handleTurn() from the aborted turn resolving late
    // must not throw or re-open the door for isBusy to stay stuck.
    resolveHandleTurn({ reply: "stale", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } });
    await new Promise((r) => setTimeout(r, 5));
  });

  it("on a barge-in, remembers exactly what the caller HEARD (played audio), not everything that was generated", async () => {
    let rejectHandleTurn!: (err: unknown) => void;
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      opts.onReplyChunk("Alex, before I get to that —");
      opts.onReplyChunk("you mentioned your leg is swollen.");
      opts.onReplyChunk("Is it worse than yesterday?");
      return new Promise((_resolve, reject) => {
        rejectHandleTurn = reject;
      });
    });

    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);

    capturedOnTranscript!("tell me about my exercise", true);
    await new Promise((r) => setTimeout(r, 10));
    const speak = speakStreamInstances[speakStreamInstances.length - 1];
    // 8 kHz PCM16 = 16 bytes per ms. Clause 1: 100 ms. Clause 2: 200 ms, sent in two halves. Clause 3: never voiced.
    speak.emitAudio(Buffer.alloc(1600));
    speak.finishSegment();
    speak.emitAudio(Buffer.alloc(1600));
    speak.emitAudio(Buffer.alloc(1600));
    speak.finishSegment();
    const markNames = mockWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0])).filter((m: any) => m.event === "mark").map((m: any) => m.mark.name);
    expect(markNames.length).toBe(3);
    // Twilio says playback got through clause 1 and half of clause 2 (the mark after the 2nd chunk)…
    onMessage(Buffer.from(JSON.stringify({ event: "mark", mark: { name: markNames[0] } })));
    onMessage(Buffer.from(JSON.stringify({ event: "mark", mark: { name: markNames[1] } })));
    // …and the caller cuts in.
    capturedOnTranscript!("stop, that is not what I asked", false);
    // Twilio echoes the last mark after "clear": that audio was NOT heard and must not count.
    onMessage(Buffer.from(JSON.stringify({ event: "mark", mark: { name: markNames[2] } })));
    rejectHandleTurn(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await new Promise((r) => setTimeout(r, 15));

    expect(recordInterruptedReplyMock).toHaveBeenCalledTimes(1);
    const call = recordInterruptedReplyMock.mock.calls[0][0];
    expect(call.partialText).toBe("Alex, before I get to that — you mentioned your");
    expect(call.unheardText).toBe("leg is swollen. Is it worse than yesterday?");
    expect(call.clientId).toBe("test-client");
  });

  it("records nothing when the caller cut in before any of the reply had played", async () => {
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      opts.onReplyChunk("Let me look that up for you.");
      return new Promise(() => {});
    });
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnTranscript!("what are my results", true);
    await new Promise((r) => setTimeout(r, 10));
    speakStreamInstances[speakStreamInstances.length - 1].emitAudio(Buffer.alloc(1600));
    capturedOnTranscript!("actually never mind", false);
    await new Promise((r) => setTimeout(r, 10));
    expect(recordInterruptedReplyMock).not.toHaveBeenCalled();
  });

  it("does NOT persist an interrupted reply when nothing was actually spoken before the failure (a same-turn technical failure, not a real barge-in)", async () => {
    handleTurnMock.mockImplementation((_input: any, _opts: any) => {
      return Promise.reject(new Error("some unrelated handleTurn failure"));
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("hello", true);
    await new Promise((r) => setTimeout(r, 10));

    expect(recordInterruptedReplyMock).not.toHaveBeenCalled();
  });

  it("never stops the agent for noise alone — a cough, a click or a steady hum", async () => {
    let capturedAbortSignal: AbortSignal | undefined;
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      capturedAbortSignal = opts.abortSignal;
      opts.onReplyChunk("Starting a long reply");
      return new Promise(() => {});
    });

    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);

    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));

    // Loud speech-shaped frames (a cough) and loud flat frames (a hum):
    // without any words behind them, nothing happens.
    const frames = [makeVoicedMulawFrame(), makeVoicedMulawFrame(), makeVoicedMulawFrame(), ...Array(10).fill(makeFlatLoudMulawFrame())];
    for (const frame of frames) {
      onMessage(Buffer.from(JSON.stringify({ event: "media", media: { payload: frame.toString("base64") } })));
    }

    expect(capturedAbortSignal?.aborted).toBe(false);
    expect(sentEventTypes(mockWs)).not.toContain("clear");
  });

  it("keeps talking through listening sounds (hmm, yeah okay, I see)", async () => {
    let capturedAbortSignal: AbortSignal | undefined;
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      capturedAbortSignal = opts.abortSignal;
      opts.onReplyChunk("Starting a long reply");
      return new Promise(() => {});
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));

    for (const t of ["hmm", "yeah okay", "Mm-hmm.", "I see", "uh huh"]) {
      capturedOnTranscript!(t, false);
      capturedOnTranscript!(t, true);
    }
    await new Promise((r) => setTimeout(r, 10));

    expect(capturedAbortSignal?.aborted).toBe(false);
    expect(sentEventTypes(mockWs)).not.toContain("clear");
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
  });
});

describe("TelephonyStreamHandler — caller continues after a pause", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    speakStreamInstances.length = 0;
    capturedOnTranscript = null;
  });

  it("answers the whole sentence when the rest arrives before the reply starts", async () => {
    const turns: Array<{ transcript: string; signal: AbortSignal }> = [];
    const resolvers: Array<(v: any) => void> = [];
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      turns.push({ transcript: input.transcript, signal: opts.abortSignal });
      return new Promise((resolve) => resolvers.push(resolve));
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("I'm really worried that something", true);
    await new Promise((r) => setTimeout(r, 5));
    // Still thinking, nothing spoken yet — the patient carries on.
    capturedOnTranscript!("went wrong in the surgery", true);
    await new Promise((r) => setTimeout(r, 5));

    expect(turns.map((t) => t.transcript)).toEqual([
      "I'm really worried that something",
      "I'm really worried that something went wrong in the surgery",
    ]);
    expect(turns[0].signal.aborted).toBe(true);
    expect(turns[1].signal.aborted).toBe(false);

    // The cancelled first turn finishing late must not free the line while
    // the merged turn is still running: a third sentence now merges again
    // rather than starting an overlapping turn.
    resolvers[0]({ reply: "stale", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } });
    await new Promise((r) => setTimeout(r, 5));
    capturedOnTranscript!("and it hurts", true);
    await new Promise((r) => setTimeout(r, 5));
    expect(turns[2].transcript).toBe("I'm really worried that something went wrong in the surgery and it hurts");
    expect(turns[1].signal.aborted).toBe(true);
  });

  it("an interruption after the agent has been talking a while is a new request, not a continuation", async () => {
    const turns: string[] = [];
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      turns.push(input.transcript);
      opts.onReplyChunk("Let me check that.");
      return new Promise(() => {});
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      capturedOnTranscript!("how are my results", true);
      await new Promise((r) => setTimeout(r, 5));
      skew = CONFIG.stt.continuationWindowMs + 2000; // the agent has been speaking for a while
      capturedOnTranscript!("never mind", true);
      await new Promise((r) => setTimeout(r, 5));
    } finally {
      nowSpy.mockRestore();
    }

    expect(turns).toEqual(["how are my results", "never mind"]);
    expect(sentEventTypes(mockWs)).toContain("clear");
  });

  it("pause → agent starts answering → caller carries on: ONE reply to the whole sentence", async () => {
    const turns: Array<{ transcript: string; signal: AbortSignal }> = [];
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      turns.push({ transcript: input.transcript, signal: opts.abortSignal });
      opts.onReplyChunk("Sure, one moment.");
      return new Promise(() => {});
    });

    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnTranscript!("I need to book an appointment for tomorrow", true);
    await new Promise((r) => setTimeout(r, 5));
    // The agent has just started talking; the caller wasn't finished.
    capturedOnTranscript!("at 9 pm", true);
    await new Promise((r) => setTimeout(r, 5));

    expect(sentEventTypes(mockWs)).toContain("clear"); // the half-answer stops at once
    expect(turns.map((t) => t.transcript)).toEqual([
      "I need to book an appointment for tomorrow",
      "I need to book an appointment for tomorrow at 9 pm",
    ]);
    expect(turns[0].signal.aborted).toBe(true);
    expect(turns[1].signal.aborted).toBe(false);
  });

  it("the continuation is used once: the sentence after it is answered on its own", async () => {
    const turns: string[] = [];
    let n = 0;
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      turns.push(input.transcript);
      if (n++ < 1) opts.onReplyChunk("Sure.");
      return Promise.resolve({ reply: "ok", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } });
    });
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnTranscript!("book me for Friday", true);
    await new Promise((r) => setTimeout(r, 5));
    capturedOnTranscript!("thanks", true);
    await new Promise((r) => setTimeout(r, 5));
    expect(turns).toEqual(["book me for Friday", "thanks"]);
  });
});

describe("TelephonyStreamHandler — selective interruption (fillers, Hindi, background, local VAD)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    speakStreamInstances.length = 0;
    capturedOnTranscript = null;
  });

  const mediaMsg = (frame: Buffer) => Buffer.from(JSON.stringify({ event: "media", media: { payload: frame.toString("base64") } }));
  const feedFrames = (onMessage: (b: Buffer) => void, frame: Buffer, n: number) => {
    for (let i = 0; i < n; i++) onMessage(mediaMsg(frame));
  };
  const replyThatNeverEnds = () =>
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      opts.onReplyChunk("Starting a long reply");
      return new Promise(() => {});
    });

  it("treats Devanagari speech as a real interruption but Hindi 'haan ji' as listening", async () => {
    replyThatNeverEnds();
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));

    capturedOnTranscript!("हाँ जी", false);
    capturedOnTranscript!("haan haan", false);
    expect(sentEventTypes(mockWs)).not.toContain("clear");

    capturedOnTranscript!("नहीं, मैं ठीक हूँ", false);
    expect(sentEventTypes(mockWs)).toContain("clear");
  });

  it("ignores 1-2 letter noise fragments while the agent talks", async () => {
    replyThatNeverEnds();
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));

    capturedOnTranscript!("a", false);
    capturedOnTranscript!("so", false);
    expect(sentEventTypes(mockWs)).not.toContain("clear");
  });

  it("does not start a turn for a standalone 'um' / 'hmm' while the line is idle", async () => {
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnTranscript!("Um.", true);
    capturedOnTranscript!("हम्म", true);
    await new Promise((r) => setTimeout(r, 10));
    expect(handleTurnMock).not.toHaveBeenCalled();
  });

  it("stops the agent on sustained caller speech alone — Twilio clear first, then the TTS stream, then the LLM", async () => {
    let signal: AbortSignal | undefined;
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      signal = opts.abortSignal;
      opts.onReplyChunk("Starting a long reply");
      return new Promise(() => {});
    });
    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);

    // The caller speaks first, so the VAD learns their voice level.
    feedFrames(onMessage, makeVoicedMulawFrame(), 30);
    feedFrames(onMessage, Buffer.alloc(160, 0xff), 15); // the pause before the agent answers
    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));
    const stream = speakStreamInstances[0];
    expect(sentEventTypes(mockWs)).not.toContain("clear");

    // Agent is talking; the caller breaks in — no transcript has arrived yet.
    feedFrames(onMessage, makeVoicedMulawFrame(), 20); // 400ms: still below the sustained threshold
    expect(sentEventTypes(mockWs)).not.toContain("clear");
    feedFrames(onMessage, makeVoicedMulawFrame(), 20); // 800ms: sustained

    expect(sentEventTypes(mockWs)).toContain("clear");
    expect(stream.clear).toHaveBeenCalled();
    expect(signal?.aborted).toBe(true);

    const clearSendOrder = mockWs.send.mock.invocationCallOrder[mockWs.send.mock.calls.findIndex((c: any[]) => JSON.parse(c[0]).event === "clear")];
    expect(clearSendOrder).toBeLessThan(stream.clear.mock.invocationCallOrder[0]);
  });

  it("does not energy-barge-in on loud-but-flat noise, and never before the caller's voice is learned", async () => {
    replyThatNeverEnds();
    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);

    capturedOnTranscript!("tell me a long story", true);
    await new Promise((r) => setTimeout(r, 10));
    // Never calibrated here (the caller hasn't spoken yet), and flat loud
    // noise isn't speech-shaped anyway.
    feedFrames(onMessage, makeFlatLoudMulawFrame(), 80);
    expect(sentEventTypes(mockWs)).not.toContain("clear");
  });

  it("Gnani: words that arrive ~1 s after the caller stopped still interrupt (its text comes only after silence)", async () => {
    const run = async (provider: "deepgram" | "gnani") => {
      replyThatNeverEnds();
      const mockWs = makeMockWs();
      const { TelephonyStreamHandler } = await import("../../lib/telephony/stream-handler");
      const handler = new TelephonyStreamHandler({ ws: mockWs, callSid: `t-${provider}`, clientId: "test-client", callerNumber: "+15551234567" });
      await new Promise((r) => setTimeout(r, 5));
      const onMessage = mockWs.listeners["message"][0];
      onMessage(Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "stream-1" } })));
      await new Promise((r) => setTimeout(r, 5));
      (handler as any).speechProvider = provider;

      feedFrames(onMessage, makeVoicedMulawFrame(), 40); // the caller's voice level is learned
      feedFrames(onMessage, Buffer.alloc(160, 0xff), 15);
      capturedOnTranscript!("I took the tablets this morning", true);
      await new Promise((r) => setTimeout(r, 10));
      // The caller carries on over the agent (shorter than an energy barge-in), then stops; the text comes 1.2 s later.
      feedFrames(onMessage, makeVoicedMulawFrame(), 30);
      feedFrames(onMessage, Buffer.alloc(160, 0xff), 60);
      capturedOnTranscript!("but the pain came back after lunch", true);
      return sentEventTypes(mockWs).includes("clear");
    };
    expect(await run("gnani")).toBe(true);
    // Deepgram's words come while the caller talks: words with no speech in the last second are still background.
    expect(await run("deepgram")).toBe(false);
  });

  it("drops a turn with no near-field caller speech behind it (background talker), once the caller's level is known", async () => {
    handleTurnMock.mockImplementation(async (_input: any, opts: any) => {
      opts.onReplyChunk("Fine.");
      return { reply: "Fine.", trace: { emotion: { current: { label: "neutral" } }, agent: undefined } };
    });
    const mockWs = makeMockWs();
    const onMessage = await startCall(mockWs);

    feedFrames(onMessage, makeVoicedMulawFrame(), 40);
    capturedOnTranscript!("what are your hours", true);
    await new Promise((r) => setTimeout(r, 10));
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
    // Twilio echoes the mark once the reply has played.
    const mark = mockWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0])).find((m: any) => m.event === "mark");
    if (mark) onMessage(Buffer.from(JSON.stringify({ event: "mark", streamSid: "stream-1", mark: { name: mark.mark.name } })));

    // Words arrive from the STT but the caller's mic carried no speech (a TV in the room).
    capturedOnTranscript!("and then the senator said", true);
    await new Promise((r) => setTimeout(r, 10));
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
  });
});

describe("TelephonyStreamHandler — preemptive turns (reply prepared during the end-of-turn wait)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    speakStreamInstances.length = 0;
    capturedOnTranscript = null;
    capturedOnCandidate = null;
  });

  const sentTexts = () => speakStreamInstances.flatMap((s) => s.sendText.mock.calls.map((c: any[]) => c[0]));

  it("starts the reply when the caller pauses, holds it silently, and speaks it the moment the turn is confirmed", async () => {
    const calls: Array<{ transcript: string; gate?: Promise<boolean>; signal: AbortSignal }> = [];
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      calls.push({ transcript: input.transcript, gate: opts.commitGate, signal: opts.abortSignal });
      opts.onReplyChunk("Sure, nine pm tomorrow works.");
      return new Promise(() => {});
    });
    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnCandidate!("book me for tomorrow at nine pm");
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1);
    expect(calls[0].gate).toBeInstanceOf(Promise);
    expect(sentTexts()).toEqual([]); // prepared, but nothing spoken yet

    capturedOnTranscript!("Book me for tomorrow at nine PM.", true);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1); // reused, not started again
    await expect(calls[0].gate).resolves.toBe(true);
    expect(sentTexts()).toEqual(["Sure, nine pm tomorrow works."]);
  });

  it("discards the prepared reply (unsaid, unsaved) when the caller carried on, and answers the real sentence", async () => {
    const calls: Array<{ transcript: string; gate?: Promise<boolean>; signal: AbortSignal }> = [];
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      calls.push({ transcript: input.transcript, gate: opts.commitGate, signal: opts.abortSignal });
      opts.onReplyChunk(`reply to: ${input.transcript}`);
      return new Promise(() => {});
    });
    const mockWs = makeMockWs();
    await startCall(mockWs);

    capturedOnCandidate!("I need an appointment for");
    await new Promise((r) => setTimeout(r, 10));
    capturedOnTranscript!("I need an appointment for my knee", true);
    await new Promise((r) => setTimeout(r, 10));

    expect(calls.map((c) => c.transcript)).toEqual(["I need an appointment for", "I need an appointment for my knee"]);
    await expect(calls[0].gate).resolves.toBe(false);
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].gate).toBeUndefined();
    expect(sentTexts()).toEqual(["reply to: I need an appointment for my knee"]);
  });

  it("a newer pause with different words replaces the older prepared reply", async () => {
    const calls: Array<{ transcript: string; gate?: Promise<boolean> }> = [];
    handleTurnMock.mockImplementation((input: any, opts: any) => {
      calls.push({ transcript: input.transcript, gate: opts.commitGate });
      return new Promise(() => {});
    });
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnCandidate!("my knee");
    await new Promise((r) => setTimeout(r, 5));
    capturedOnCandidate!("my knee"); // same words again: nothing new starts
    capturedOnCandidate!("my knee is swollen");
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.map((c) => c.transcript)).toEqual(["my knee", "my knee is swollen"]);
    await expect(calls[0].gate).resolves.toBe(false);
  });

  it("never prepares a reply while the agent is busy or for a filler like 'um'", async () => {
    handleTurnMock.mockImplementation((_input: any, opts: any) => {
      opts.onReplyChunk("Talking now.");
      return new Promise(() => {});
    });
    const mockWs = makeMockWs();
    await startCall(mockWs);
    capturedOnCandidate!("umm");
    await new Promise((r) => setTimeout(r, 5));
    expect(handleTurnMock).not.toHaveBeenCalled();
    capturedOnTranscript!("hello there", true);
    await new Promise((r) => setTimeout(r, 5));
    capturedOnCandidate!("what time is it");
    await new Promise((r) => setTimeout(r, 5));
    expect(handleTurnMock).toHaveBeenCalledTimes(1);
  });
});
