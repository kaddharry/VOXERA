import { describe, it, expect } from "vitest";
import { detectAudioEmotion } from "../../lib/emotion/audio-emotion";
import { detectTextEmotionLexicon, fuseEmotion } from "../../lib/emotion/detect";
import type { AcousticFeatures, EmotionSignal } from "../../lib/types";

// The live call: 242 Hz, 188 wpm, quiet-to-moderate volume, a calm worried patient.
const worriedPatient: AcousticFeatures = {
  rmsEnergy: 900, zeroCrossingRate: 0.17, pitchHz: 242, pitchVariation: 0.3, speakingRateWPM: 188,
  pauseDurationMs: 300, pauseCount: 1, durationMs: 4000, energyModulationRate: 0.1, pitchContour: "flat",
};
const sig = (label: EmotionSignal["label"], confidence: number, source: EmotionSignal["source"]): EmotionSignal => ({
  label, intensity: 0.4, confidence, confidenceCategory: { level: "medium" } as never, vad: { v: 0, a: 0, d: 0 }, source, at: 0,
});

describe("a calm, mildly worried patient is not read as excited", () => {
  it("fast, ordinary-pitch, not loud speech is not excitement or joy", () => {
    const r = detectAudioEmotion(worriedPatient);
    expect(["excitement", "joy"]).not.toContain(r?.label);
  });
  it("genuinely loud, animated, high speech can still be excitement", () => {
    const r = detectAudioEmotion({ ...worriedPatient, rmsEnergy: 3800, pitchHz: 300, pitchVariation: 0.6, speakingRateWPM: 205, energyModulationRate: 0.3 });
    expect(r?.label).toBe("excitement");
  });
  it("voice alone does not turn unsure words into excitement", () => {
    const fused = fuseEmotion(sig("neutral", 0.5, "text"), sig("excitement", 0.57, "audio"));
    expect(fused.label).toBe("neutral");
  });
  it("a confident voice reading of fear does win over unsure words", () => {
    expect(fuseEmotion(sig("neutral", 0.5, "text"), sig("fear", 0.71, "audio")).label).toBe("fear");
  });
  it("positive words plus an excited voice are still excitement", () => {
    expect(fuseEmotion(sig("joy", 0.6, "text"), sig("excitement", 0.6, "audio")).label).not.toBe("neutral");
  });
});

describe("symptom reports are not celebrations", () => {
  for (const t of ["I got a fever last night", "finally the stitches started hurting", "the doctor fixed an appointment", "I got my results back", "it is a third party issue"]) {
    it(`"${t}"`, () => {
      const r = detectTextEmotionLexicon(t);
      expect(["excitement", "joy"]).not.toContain(r.label);
    });
  }
  it("real good news still counts", () => {
    expect(detectTextEmotionLexicon("I just got a job offer").label).toBe("excitement");
    expect(detectTextEmotionLexicon("my pain is gone, I am feeling much better").label).toBe("joy");
  });
  it("'a little worried' is mild worry, plain 'worried' stays fear", () => {
    expect(detectTextEmotionLexicon("I am a little worried").label).toBe("worry");
    expect(detectTextEmotionLexicon("I am worried").label).toBe("fear");
  });
});
