import { describe, it, expect } from "vitest";
import { slotOfferFromResult } from "../../lib/agent/llm";

const result = JSON.stringify({
  provider: "Dr. Rohan Mehta", date: "2026-12-05", timezone: "Asia/Kolkata",
  slots: [{ start: "a", label: "Sat 5 Dec, 9:00 am" }, { start: "b", label: "Sat 5 Dec, 9:20 am" }, { start: "c", label: "Sat 5 Dec, 10:20 am" }, { start: "d", label: "Sat 5 Dec, 11:00 am" }],
});
const user = (line: string, lang = "English") => `=== CURRENT TURN ===\nCALLER LANGUAGE THIS TURN: ${lang} — call language.\nUSER: ${line}`;

describe("slot offer without a second model round", () => {
  it("offers up to three open times from the tool result", () => {
    expect(slotOfferFromResult(result, user("Tell me the slots available for tomorrow"))).toBe(
      "I have openings with Dr. Rohan Mehta on Sat 5 Dec at 9:00 am, 9:20 am or 10:20 am. Which time works for you?",
    );
  });
  it("leaves it to the model when the caller named a time (it must book that slot)", () => {
    expect(slotOfferFromResult(result, user("Ten twenty AM."))).toBeNull();
    expect(slotOfferFromResult(result, user("book me at 10:20"))).toBeNull();
  });
  it("leaves non-English callers and error or already-booked results to the model", () => {
    expect(slotOfferFromResult(result, user("कल के स्लॉट बताइए", "Hindi"))).toBeNull();
    expect(slotOfferFromResult(JSON.stringify({ error: "Unknown provider." }), user("any slots tomorrow"))).toBeNull();
    expect(slotOfferFromResult(JSON.stringify({ slots: [], alreadyBookedForThisPatient: [{ start: "x" }] }), user("any slots tomorrow"))).toBeNull();
  });
  it("asks for another day when nothing is open", () => {
    expect(slotOfferFromResult(JSON.stringify({ provider: "Dr. Rohan Mehta", slots: [] }), user("any slots tomorrow"))).toContain("no open times");
  });
});
