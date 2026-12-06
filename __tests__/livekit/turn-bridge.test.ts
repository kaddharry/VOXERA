import { describe, it, expect, vi, beforeEach } from "vitest";

const handleTurn = vi.fn();
vi.mock("../../lib/agent/orchestrator", () => ({ handleTurn: (...a: unknown[]) => handleTurn(...a) }));
const normalizeTranscript = vi.fn(async (t: string) => t);
vi.mock("../../lib/agent/transcript-language", () => ({ normalizeTranscript: (...a: [string]) => normalizeTranscript(...a) }));

import { LivekitTurnBridge } from "../../lib/livekit/turn-bridge";
import { TurnMarks } from "../../lib/realtime/turn-latency";
import type { LivekitCallContext } from "../../lib/livekit/call-context";

const call: LivekitCallContext = { callSid: "CA1", sessionId: "tel-1", userId: "caller-1555", clientId: "c1", callerNumber: "+1555", agentId: "a1", patientId: "p1" };
const collect = async (gen: AsyncGenerator<string>) => { const out: string[] = []; for await (const c of gen) out.push(c); return out; };

beforeEach(() => { handleTurn.mockReset(); normalizeTranscript.mockClear(); });

describe("LivekitTurnBridge", () => {
  it("calls the existing handleTurn with the call's identity and streams clauses in order", async () => {
    handleTurn.mockImplementation(async (_in, opts) => {
      opts.onReplyChunk("Hello there.");
      await Promise.resolve();
      opts.onReplyChunk("How are you?");
      return { reply: "Hello there. How are you?", trace: {} };
    });
    const bridge = new LivekitTurnBridge(call, { language: "en-IN" });
    expect(await collect(bridge.reply("hi"))).toEqual(["Hello there.", "How are you?"]);
    const input = handleTurn.mock.calls[0][0];
    expect(input).toMatchObject({ sessionId: "tel-1", userId: "caller-1555", clientId: "c1", agentId: "a1", patientId: "p1", callerNumber: "+1555", transcript: "hi", language: "en-IN" });
    expect(handleTurn.mock.calls[0][1].deferDiagnostics).toBe(true);
  });

  it("sends the normalized transcript to the orchestrator", async () => {
    normalizeTranscript.mockResolvedValueOnce("yes I am Hardik");
    handleTurn.mockResolvedValue({ reply: "", trace: {} });
    await collect(new LivekitTurnBridge(call).reply("yes आई एम हार्दिक"));
    expect(handleTurn.mock.calls[0][0].transcript).toBe("yes I am Hardik");
  });

  it("marks the first clause for latency", async () => {
    handleTurn.mockImplementation(async (_in, opts) => { opts.onReplyChunk("One."); return { reply: "One.", trace: {} }; });
    const marks = new TurnMarks(Date.now(), 0);
    const spy = vi.spyOn(marks, "firstClause");
    await collect(new LivekitTurnBridge(call).reply("hi", marks));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("aborts generation and stops yielding when interrupted", async () => {
    let signal!: AbortSignal;
    handleTurn.mockImplementation(async (_in, opts) => {
      signal = opts.abortSignal;
      opts.onReplyChunk("First.");
      await new Promise((r) => setTimeout(r, 20));
      opts.onReplyChunk("Never spoken.");
      return { reply: "", trace: {} };
    });
    const bridge = new LivekitTurnBridge(call);
    const out: string[] = [];
    for await (const c of bridge.reply("hi")) { out.push(c); bridge.interrupt(); }
    expect(out).toEqual(["First."]);
    expect(signal.aborted).toBe(true);
  });

  it("aborts the previous reply when a new turn starts", async () => {
    const signals: AbortSignal[] = [];
    handleTurn.mockImplementation(async (_in, opts) => { signals.push(opts.abortSignal); await new Promise((r) => setTimeout(r, 10)); return { reply: "", trace: {} }; });
    const bridge = new LivekitTurnBridge(call);
    const first = collect(bridge.reply("one"));
    await new Promise((r) => setTimeout(r, 2));
    await collect(bridge.reply("two"));
    await first;
    expect(signals[0].aborted).toBe(true);
  });

  it("keeps a requested language for later turns", async () => {
    handleTurn.mockResolvedValue({ reply: "", trace: {} });
    const bridge = new LivekitTurnBridge(call);
    await collect(bridge.reply("please speak in Hindi"));
    await collect(bridge.reply("what time is it"));
    const first = handleTurn.mock.calls[0][0].languageLock;
    expect(first).toBeTruthy();
    expect(handleTurn.mock.calls[1][0].languageLock).toEqual(first);
  });

  it("ends quietly (no throw, no clauses) when the orchestrator fails", async () => {
    handleTurn.mockRejectedValue(new Error("llm down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await collect(new LivekitTurnBridge(call).reply("hi"))).toEqual([]);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
