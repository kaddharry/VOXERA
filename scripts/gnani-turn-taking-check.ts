/**
 * Live check of Gnani turn-taking against the real Gnani STT/TTS APIs.
 *
 * For each scenario it synthesizes the caller's words with Gnani TTS, puts a pause between the two halves (as a
 * caller taking a breath would), streams the audio to Gnani STT at real-time pace through GnaniLiveSttWrapper, and
 * reports:
 *   - raw:   every sentence Gnani itself sent (each of these used to start its own agent reply)
 *   - turns: what the call handler now receives as finished turns (GnaniTurnAssembler)
 *   - agent answers: after the call handler's own merge for a caller who resumes just after the agent started
 *     replying (TurnContinuation, the same rule lib/telephony/stream-handler.ts applies on barge-in)
 * The pause is the exact silence between the words (Gnani TTS's own padding is trimmed).
 *
 * Usage: npx tsx --env-file=.env.local scripts/gnani-turn-taking-check.ts
 */
import { synthesizeGnaniLinear16 } from "../lib/tts/gnani";
import { GnaniLiveSttWrapper } from "../lib/speech/gnani-adapter";
import { TurnContinuation } from "../lib/realtime/turn-continuation";
import { CONFIG } from "../lib/config";

interface Scenario {
  name: string;
  language: "en-IN" | "hi-IN" | "hi-en";
  first: string;
  pauseMs: number;
  second: string;
  expectTurns: number;
}

const SCENARIOS: Scenario[] = [
  { name: "English, short breath (600 ms)", language: "en-IN", first: "I need to book an appointment for tomorrow", pauseMs: 600, second: "at 9 pm please.", expectTurns: 1 },
  { name: "Hinglish, breath (700 ms)", language: "hi-en", first: "Mujhe kal ke liye appointment chahiye", pauseMs: 700, second: "subah nau baje.", expectTurns: 1 },
  { name: "Hindi, trailing 'और' (1.2 s)", language: "hi-IN", first: "मुझे घुटने में दर्द है और", pauseMs: 1200, second: "सूजन भी बढ़ रही है।", expectTurns: 1 },
  { name: "English, long pause (1.4 s) — STT ends the turn, the call handler merges", language: "en-IN", first: "Can you book me with Dr. Rao", pauseMs: 1400, second: "on Friday morning.", expectTurns: 2 },
  { name: "Two separate questions (3.5 s gap)", language: "en-IN", first: "What time do you open?", pauseMs: 3500, second: "Do I need to bring anything?", expectTurns: 2 },
];

/** Cuts the TTS's leading/trailing near-silence so the pause between the halves is exactly what we insert. */
function trim(pcm: Buffer, threshold = 400): Buffer {
  const n = pcm.length / 2;
  let a = 0;
  let b = n - 1;
  while (a < n && Math.abs(pcm.readInt16LE(a * 2)) < threshold) a++;
  while (b > a && Math.abs(pcm.readInt16LE(b * 2)) < threshold) b--;
  return pcm.subarray(a * 2, (b + 1) * 2);
}

const RATE = 8000;
const FRAME = 320; // 20 ms of 8 kHz PCM16, like Twilio
const silence = (ms: number) => Buffer.alloc(Math.round((RATE * ms) / 1000) * 2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(s: Scenario) {
  // Gnani allows one TTS request at a time.
  const a = await synthesizeGnaniLinear16(s.first, { language: s.language });
  const b = await synthesizeGnaniLinear16(s.second, { language: s.language });
  const first = trim(a);
  const second = trim(b);
  const audio = Buffer.concat([silence(300), first, silence(s.pauseMs), second, silence(3500)]);
  const resumeAudioMs = 300 + first.length / 16 + s.pauseMs;

  const raw: string[] = [];
  const turns: { text: string; atMs: number }[] = [];
  const t0 = Date.now();
  const stt = new GnaniLiveSttWrapper({
    sampleRate: RATE,
    language: s.language,
    onTranscript: (text, isFinal) => { if (isFinal) turns.push({ text, atMs: Date.now() - t0 }); },
  });
  const original = stt.handleMessage.bind(stt);
  stt.handleMessage = (msg) => {
    if (msg.type === "transcript" && typeof msg.text === "string" && msg.text.trim()) raw.push(msg.text.trim());
    if (msg.type === "speech_start") raw.push("‹speech_start›");
    original(msg);
  };
  await stt.connect();
  const start = Date.now();
  const audioStartWall = start - t0;
  for (let off = 0; off < audio.length; off += FRAME) {
    stt.sendAudio(audio.subarray(off, off + FRAME));
    // Real-time pace without drift.
    await sleep(Math.max(0, start + (off / FRAME + 1) * 20 - Date.now()));
  }
  await sleep(1500);
  stt.close();

  const rawSentences = raw.filter((r) => r !== "‹speech_start›").length;
  // Call-handler stage: the caller resumed at resumeAudioMs; if a turn had already started before that, the agent
  // was answering it and the caller cut it off ~bargeInSustainedMs later (energy barge-in).
  const answers: string[] = [];
  const cont = new TurnContinuation();
  const resumeWall = audioStartWall + resumeAudioMs;
  for (const t of turns) {
    const merged = cont.take(t.text, t.atMs);
    if (merged.merged) answers[answers.length - 1] = merged.text;
    else answers.push(merged.text);
    if (t.atMs < resumeWall) cont.onBargeIn(merged.text, t.atMs, resumeWall + CONFIG.vad.bargeInSustainedMs);
  }
  const ok = turns.length === s.expectTurns && answers.length === (s.pauseMs >= 3000 ? 2 : 1);
  console.log(`\n${ok ? "PASS" : "FAIL"}  ${s.name}`);
  console.log(`  audio: "${s.first}" … ${s.pauseMs} ms pause … "${s.second}"`);
  console.log(`  Gnani raw: ${raw.join("  |  ")}`);
  console.log(`  before this fix: ${rawSentences} turn(s)   now: ${turns.length} turn(s) (expected ${s.expectTurns})`);
  for (const t of turns) console.log(`    → turn at ${t.atMs} ms: "${t.text}"`);
  console.log(`  agent answers ${answers.length}x: ${answers.map((x) => `"${x}"`).join("  +  ")}`);
  return ok;
}

(async () => {
  if (!process.env.GNANI_API_KEY) throw new Error("GNANI_API_KEY is not set (use --env-file=.env.local)");
  let pass = 0;
  for (const s of SCENARIOS) {
    try { if (await run(s)) pass++; } catch (err) { console.log(`\nERROR ${s.name}:`, err instanceof Error ? err.message : err); }
  }
  console.log(`\n${pass}/${SCENARIOS.length} scenarios behaved as expected.`);
  process.exit(pass === SCENARIOS.length ? 0 : 1);
})();
