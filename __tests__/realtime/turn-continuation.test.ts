import { describe, it, expect } from "vitest";
import { TurnContinuation } from "../../lib/realtime/turn-continuation";

describe("TurnContinuation — caller carried on right after the agent started answering", () => {
  it("joins the interrupted half to the next sentence when the cut-off came right away", () => {
    const c = new TurnContinuation(3000, 15000);
    c.onBargeIn("book me for tomorrow", 1000, 2500);
    expect(c.take("at 9 pm", 4000)).toEqual({ text: "book me for tomorrow at 9 pm", merged: true });
    // Used once only.
    expect(c.take("thanks", 4100)).toEqual({ text: "thanks", merged: false });
  });

  it("a late interruption (agent had been talking a while) is a new request, not a continuation", () => {
    const c = new TurnContinuation(3000, 15000);
    c.onBargeIn("how are my results", 1000, 9000);
    expect(c.take("never mind", 10000).merged).toBe(false);
  });

  it("forgets the half sentence if the rest never comes", () => {
    const c = new TurnContinuation(3000, 15000);
    c.onBargeIn("I wanted to", 1000, 2000);
    expect(c.take("hello?", 2000 + 16000).merged).toBe(false);
  });

  it("a barge-in with no caller turn in flight (greeting, announcement) stashes nothing", () => {
    const c = new TurnContinuation(3000, 15000);
    c.onBargeIn("", 0, 100);
    expect(c.pending).toBeNull();
  });
});
