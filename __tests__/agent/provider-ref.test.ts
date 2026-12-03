import { describe, it, expect } from "vitest";
import { isProviderId, matchProviderRef } from "../../lib/agent/provider-ref";

const DOCTORS = [
  { id: "b18b492d-fdd6-49c1-ad4a-a6fc4fb2c850", name: "Dr. Rohan Mehta" },
  { id: "0f6a1c2e-1111-4222-8333-944455556666", name: "Dr. Priya Desai" },
  { id: "0f6a1c2e-1111-4222-8333-944455557777", name: "Dr. Priya Sharma" },
];

describe("matchProviderRef — the model's providerId to the clinic's doctor", () => {
  it("accepts the real id", () => {
    expect(isProviderId(DOCTORS[0].id)).toBe(true);
    expect(matchProviderRef(DOCTORS[0].id, DOCTORS)?.name).toBe("Dr. Rohan Mehta");
  });

  // What the live drawer test produced: "rohan_mehta" and "dr_rohan_mehta" → "no free slots" for a doctor who had them.
  it.each(["rohan_mehta", "dr_rohan_mehta", "Dr. Rohan Mehta", "rohan", "MEHTA", "doctor-rohan-mehta"])("resolves %s to Dr. Rohan Mehta", (ref) => {
    expect(isProviderId(ref)).toBe(false);
    expect(matchProviderRef(ref, DOCTORS)?.id).toBe(DOCTORS[0].id);
  });

  it("refuses a reference that fits more than one doctor, or none", () => {
    expect(matchProviderRef("priya", DOCTORS)).toBeNull();
    expect(matchProviderRef("dr_gupta", DOCTORS)).toBeNull();
    expect(matchProviderRef("dr", DOCTORS)).toBeNull();
    expect(matchProviderRef("", DOCTORS)).toBeNull();
  });

  it("tells the two Priyas apart by surname", () => {
    expect(matchProviderRef("priya_desai", DOCTORS)?.name).toBe("Dr. Priya Desai");
  });
});
