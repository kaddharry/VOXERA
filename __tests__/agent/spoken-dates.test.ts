import { describe, it, expect } from "vitest";
import { expandSpokenDates, sanitizeReply, slotOfferFromResult } from "../../lib/agent/llm";
import { formatSlotLabel } from "../../lib/calendar/availability";

describe("dates are spoken in full, not '6 deck'", () => {
  it("slot labels use full weekday and month names", () => {
    expect(formatSlotLabel("2026-12-06T04:30:00Z", "Asia/Kolkata")).toBe("Sunday, 6 December, 10:00 am");
    expect(formatSlotLabel("2026-09-15T09:50:00Z", "Asia/Kolkata")).toBe("Tuesday, 15 September, 3:20 pm");
  });

  it("the instant slot offer reads naturally", () => {
    const result = JSON.stringify({ provider: "Dr. Rohan Mehta", slots: [
      { label: formatSlotLabel("2026-12-06T03:30:00Z", "Asia/Kolkata") },
      { label: formatSlotLabel("2026-12-06T03:50:00Z", "Asia/Kolkata") },
    ] });
    expect(slotOfferFromResult(result, "USER: when is the doctor free?"))
      .toBe("I have openings with Dr. Rohan Mehta on Sunday, 6 December at 9:00 am or 9:20 am. Which time works for you?");
  });

  it("expands abbreviations the model writes itself", () => {
    expect(expandSpokenDates("Your appointment is on Sat, 6 Dec at 10 am.")).toBe("Your appointment is on Saturday, 6 December at 10 am.");
    expect(expandSpokenDates("How about Dec 7th?")).toBe("How about December 7th?");
    expect(expandSpokenDates("on 6th Dec.")).toBe("on 6th December.");
    expect(expandSpokenDates("Booked for Mon 8 Sept, 2:00 pm")).toBe("Booked for Monday 8 September, 2:00 pm");
  });

  it("leaves ordinary words and full names alone", () => {
    for (const t of ["I sat down for a while.", "It's on 6 December.", "Dec is short for December.", "Don't let it mar the wound.", "See you on Sunday, 6 March."]) {
      expect(expandSpokenDates(t)).toBe(t);
    }
  });

  it("is applied to every spoken reply", () => {
    expect(sanitizeReply("Moved to Tue, 8 Dec, 11:00 am.")).toBe("Moved to Tuesday, 8 December, 11:00 am.");
  });
});
