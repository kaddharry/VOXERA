/**
 * Live turn-taking and latency report for BOTH the phone call handler (lib/telephony/stream-handler.ts) and the
 * Talk to my agent drawer (lib/testagent/stream-handler.ts), with preemptive turns on and off.
 *
 * Everything is real except the two ends of the line: real STT (Deepgram or Gnani, whatever the agent uses), real
 * LLM, real TTS, real database. A simulated caller speaks synthesized speech into the handler at real-time pace,
 * and a simulated listener plays the agent's audio back at real-time pace (Twilio marks are echoed when the audio
 * before them would have played; the drawer's playback reports are sent like the browser sends them).
 *
 * Per caller turn it measures, on the caller's side of the line:
 *   FIRST WORD = the caller's last word ended → the agent's first audio leaves the server.
 * and checks behaviour: one reply per sentence (also when the caller pauses mid-sentence), preemptive reply used
 * or discarded, how many LLM generations each turn cost, and what a barge-in stored in the conversation.
 *
 * Run: npx tsx --env-file=.env.local scripts/turn-latency-report.ts [--reps 2] [--only call|drawer] [--agent gnani|deepgram]
 * Writes the raw numbers to latency-report.json and the full server log to latency-report.log (scratch output).
 */
import { writeFileSync, appendFileSync } from "node:fs";
import { CONFIG } from "../lib/config";
import { synthesizeDeepgramRaw } from "../lib/tts/deepgram-fallback";

// ── Output: the handlers log a lot; keep it in a file, print only the report. ──────────────────────────────────
const OUT = process.env.REPORT_OUT ?? "latency-report";
writeFileSync(`${OUT}.log`, "");
const sink: Array<{ t: number; line: string }> = [];
const write = process.stdout.write.bind(process.stdout);
const say = (s = "") => write(s + "\n");
for (const k of ["log", "info", "warn", "error", "debug"] as const) {
  (console as any)[k] = (...a: unknown[]) => {
    const line = a.map((x) => (typeof x === "string" ? x : x instanceof Error ? x.stack ?? x.message : JSON.stringify(x))).join(" ");
    sink.push({ t: Date.now(), line });
    appendFileSync(`${OUT}.log`, `${new Date().toISOString().slice(11, 23)} ${line}\n`);
  };
}

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const REPS = Number(arg("reps") ?? 2);
const ONLY = arg("only");
const ONLY_AGENT = arg("agent");

const AGENTS = [
  { key: "deepgram", id: "9c049a94-4e32-48dd-b546-2a17f853b495", label: "Discharge Follow-Up Agent" },
  { key: "gnani", id: "a5f7133c-16f8-484f-a096-1082741e4377", label: "Aarti (Gnani)" },
].filter((a) => !ONLY_AGENT || a.key === ONLY_AGENT);

interface Line { kind: "say"; text: string; then?: { pauseMs: number; text: string } }
interface BargeLine { kind: "barge"; text: string; afterHeardMs: number }
type Step = Line | BargeLine;

// One conversation; each caller line waits for the agent to finish speaking (like a person would), except the
// barge-in, which talks over the agent after it has played `afterHeardMs` of its reply.
const SCRIPT: Step[] = [
  { kind: "say", text: "Yes, this is a good time to talk." },
  { kind: "say", text: "My knee has been a little swollen since yesterday." },
  { kind: "say", text: "I took the tablets this morning,", then: { pauseMs: 750, text: "but the pain came back after lunch." } },
  { kind: "say", text: "What should I do if it gets worse tonight?" },
  { kind: "barge", text: "Sorry, quick question, can I take ibuprofen with my other tablets?", afterHeardMs: 1500 },
  { kind: "say", text: "Okay, thank you so much." },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cuts the TTS's leading/trailing near-silence so "the caller stopped talking" is exact. */
function trim(pcm: Buffer, threshold = 300): Buffer {
  const n = pcm.length / 2;
  let a = 0;
  let b = n - 1;
  while (a < n && Math.abs(pcm.readInt16LE(a * 2)) < threshold) a++;
  while (b > a && Math.abs(pcm.readInt16LE(b * 2)) < threshold) b--;
  return pcm.subarray(a * 2, (b + 1) * 2);
}

function linearToMulaw(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;
  const sign = sample < 0 ? 0x80 : 0;
  if (sample < 0) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; exponent--, mask >>= 1);
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}
const toMulaw = (pcm: Buffer) => { const out = Buffer.alloc(pcm.length / 2); for (let i = 0; i < out.length; i++) out[i] = linearToMulaw(pcm.readInt16LE(i * 2)); return out; };

const voiceCache = new Map<string, Buffer>();
async function voice(text: string, rate: number): Promise<Buffer> {
  const k = `${rate}:${text}`;
  if (!voiceCache.has(k)) voiceCache.set(k, trim(await synthesizeDeepgramRaw(text, rate)));
  return voiceCache.get(k)!;
}

// ── A line to one handler: the caller's mic on one side, the listener's speaker on the other. ──────────────────
interface Turn {
  step: number;
  text: string;
  voiceEndAt: number;
  firstAudioAt?: number;
  replies: Set<string>;
  llmCalls: number;
  preemptiveUsed: boolean;
  server?: { listenMs?: number; thinkMs?: number; voiceMs?: number; firstWordMs?: number };
  reply?: string;
  bargeIn?: { stoppedAfterMs?: number; heardMs: number };
  /** Agent audio that went out while the caller was still saying this turn (ms of it). */
  talkedOverMs: number;
  /** Deepgram finished the turn on its own speech_final (fast) vs only at UtteranceEnd (slow fallback). */
  endedBy?: "speech_final" | "utterance_end" | "gnani";
}

abstract class Line_ {
  protected frameMs = 20;
  private queue: Buffer[] = [];
  private pumping = true;
  /** Wall time at which the agent's audio sent so far will have finished playing. */
  playEnd = 0;
  /** turn id → audio ms received; the reply currently playing. */
  currentReply: string | null = null;
  replyAudioMs = new Map<string, number>();
  replyStartAt = new Map<string, number>();
  lastAudioAt = 0;
  onAudio?: (replyId: string) => void;
  sentClear = 0;

  constructor(readonly rate: number) {}
  abstract frame(pcm: Buffer): void;
  abstract start(): Promise<void>;
  abstract end(): void;
  abstract get sessionId(): string;

  get frameBytes() { return (this.rate * 2 * this.frameMs) / 1000; }

  /** Real-time mic: one frame per frameMs, silence when the caller isn't talking. */
  async pump() {
    const silence = Buffer.alloc(this.frameBytes);
    const t0 = Date.now();
    let n = 0;
    while (this.pumping) {
      this.frame(this.queue.shift() ?? silence);
      n++;
      await sleep(Math.max(0, t0 + n * this.frameMs - Date.now()));
    }
  }
  stop() { this.pumping = false; }

  /** Queues speech; resolves when its last frame has gone out. */
  async speak(pcm: Buffer): Promise<number> {
    for (let o = 0; o < pcm.length; o += this.frameBytes) {
      const f = Buffer.alloc(this.frameBytes);
      pcm.copy(f, 0, o, Math.min(o + this.frameBytes, pcm.length));
      this.queue.push(f);
    }
    while (this.queue.length) await sleep(5);
    return Date.now();
  }

  /** Agent audio arrived: it plays after whatever is already playing (100 ms jitter buffer when starting fresh). */
  protected agentAudio(replyId: string, ms: number) {
    const now = Date.now();
    if (this.currentReply !== replyId) { this.currentReply = replyId; this.replyStartAt.set(replyId, Math.max(now + 100, this.playEnd)); }
    this.playEnd = Math.max(this.playEnd, now + 100) + ms;
    this.replyAudioMs.set(replyId, (this.replyAudioMs.get(replyId) ?? 0) + ms);
    this.lastAudioAt = now;
    this.onAudio?.(replyId);
  }
  /** ms of the reply that have been heard by now. */
  heardMs(replyId: string): number {
    const start = this.replyStartAt.get(replyId);
    if (start === undefined) return 0;
    return Math.max(0, Math.min(this.replyAudioMs.get(replyId) ?? 0, Date.now() - start));
  }
  protected stopPlayback() { this.playEnd = Date.now(); this.currentReply = null; }
  /** Barge-in hook: the drawer's browser VAD reports it; on calls the server works it out from the audio. */
  bargeIn(_replyId: string) {}
}

class CallLine extends Line_ {
  private ws: any;
  private handler: any;
  private marks: Array<{ name: string; at: number }> = [];
  private markTimer: ReturnType<typeof setInterval>;
  private callSid = `CA_lat_${Date.now().toString(36)}`;
  private replySeq = 0;
  private lastOutAt = 0;
  constructor(private agentId: string, private clientId: string) {
    super(8000);
    const listeners: Record<string, Array<(...a: any[]) => void>> = {};
    this.ws = {
      readyState: 1,
      on: (e: string, cb: (...a: any[]) => void) => { (listeners[e] ||= []).push(cb); },
      send: (raw: string) => this.fromServer(JSON.parse(raw)),
      close: () => {},
      emit: (e: string, ...a: any[]) => (listeners[e] ?? []).forEach((cb) => cb(...a)),
    };
    // Twilio echoes a mark once everything sent before it has played.
    this.markTimer = setInterval(() => {
      const now = Date.now();
      while (this.marks.length && this.marks[0].at <= now) this.toServer({ event: "mark", streamSid: "MZ1", mark: { name: this.marks.shift()!.name } });
    }, 10);
  }
  get sessionId() { return this.handler.sessionId as string; }
  get provider() { return this.handler.speechProvider as string; }
  async start() {
    const { TelephonyStreamHandler } = await import("../lib/telephony/stream-handler");
    this.handler = new TelephonyStreamHandler({ ws: this.ws, callSid: this.callSid, clientId: this.clientId, callerNumber: "+910000000000", agentId: this.agentId });
    this.toServer({ event: "connected" });
    this.toServer({ event: "start", start: { streamSid: "MZ1", callSid: this.callSid, customParameters: { clientId: this.clientId, agentId: this.agentId } } });
    void this.pump();
  }
  private toServer(m: object) { this.ws.emit("message", Buffer.from(JSON.stringify(m))); }
  frame(pcm: Buffer) { this.toServer({ event: "media", streamSid: "MZ1", media: { payload: toMulaw(pcm).toString("base64") } }); }
  private fromServer(m: any) {
    if (m.event === "media") {
      const now = Date.now();
      // Twilio has no reply ids: a gap of >700 ms without audio after playback finished starts a new reply.
      if (!this.currentReply || (now - this.lastOutAt > 700 && now > this.playEnd)) this.currentReply = null;
      const id = this.currentReply ?? `r${++this.replySeq}`;
      this.lastOutAt = now;
      this.agentAudio(id, Buffer.from(m.media.payload, "base64").length / 8);
    } else if (m.event === "mark") {
      this.marks.push({ name: m.mark.name, at: this.playEnd });
    } else if (m.event === "clear") {
      this.sentClear = Date.now();
      this.stopPlayback();
      // After a clear Twilio echoes every pending mark at once.
      const pending = this.marks.splice(0);
      for (const k of pending) this.toServer({ event: "mark", streamSid: "MZ1", mark: { name: k.name } });
    }
  }
  end() {
    this.toServer({ event: "stop" });
    clearInterval(this.markTimer);
    this.stop();
  }
}

class DrawerLine extends Line_ {
  private ws: any;
  private handler: any;
  serverLatency = new Map<string, any>();
  replyText = new Map<string, string>();
  constructor(private agentId: string, private clientId: string) {
    super(16000);
    this.frameMs = 100; // the drawer batches mic audio into ~100 ms frames
    const listeners: Record<string, Array<(...a: any[]) => void>> = {};
    this.ws = {
      readyState: 1,
      on: (e: string, cb: (...a: any[]) => void) => { (listeners[e] ||= []).push(cb); },
      send: (raw: string) => this.fromServer(JSON.parse(raw)),
      close: () => {},
      emit: (e: string, ...a: any[]) => (listeners[e] ?? []).forEach((cb) => cb(...a)),
    };
  }
  get sessionId() { return this.handler.sessionId as string; }
  get provider() { return this.handler.speechProvider as string; }
  async start() {
    const { TestAgentStreamHandler } = await import("../lib/testagent/stream-handler");
    this.handler = new TestAgentStreamHandler({ ws: this.ws, agentId: this.agentId, clientId: this.clientId });
    void this.pump();
  }
  frame(pcm: Buffer) { this.ws.emit("message", pcm, true); }
  /** Like the browser's VAD: talking while the agent's audio is playing stops it ~250 ms in. */
  async speak(pcm: Buffer): Promise<number> {
    const id = this.currentReply;
    if (id && Date.now() < this.playEnd) setTimeout(() => { if (this.currentReply === id) this.bargeIn(id); }, 250);
    return super.speak(pcm);
  }
  private control(m: object) { this.ws.emit("message", Buffer.from(JSON.stringify(m)), false); }
  private fromServer(m: any) {
    if (m.type === "reply_audio_chunk") {
      const ms = Buffer.from(m.audio, "base64").length / ((m.sampleRate ?? 24000) * 2 / 1000);
      this.agentAudio(m.turnId, ms);
      // like the browser: report playback as each chunk finishes
      const id = m.turnId;
      setTimeout(() => { if (this.currentReply === id) this.control({ type: "playback", turnId: id, playedMs: Math.round(this.heardMs(id)) }); }, Math.max(0, this.playEnd - Date.now()));
    } else if (m.type === "latency") this.serverLatency.set(m.turnId, m.latency);
    else if (m.type === "reply_text") this.replyText.set(m.turnId, m.text);
  }
  bargeIn(replyId: string) {
    const playedMs = Math.round(this.heardMs(replyId));
    this.stopPlayback();
    this.control({ type: "barge_in", turnId: replyId, playedMs });
  }
  end() {
    this.ws.emit("close", 1000, Buffer.from(""));
    this.stop();
  }
}

// ── One conversation ────────────────────────────────────────────────────────────────────────────────────────────
async function conversation(path: "call" | "drawer", agent: (typeof AGENTS)[number], preemptive: boolean, rep: number) {
  (CONFIG.llm as { preemptiveTurns: boolean }).preemptiveTurns = preemptive;
  const clientId = process.env.DEFAULT_CLIENT_ID ?? "";
  const line = path === "call" ? new CallLine(agent.id, clientId) : new DrawerLine(agent.id, clientId);
  // Every caller line is synthesized up front, so nothing the caller says waits on a TTS request.
  for (const st of SCRIPT) {
    await voice(st.text, line.rate);
    if (st.kind === "say" && st.then) await voice(st.then.text, line.rate);
  }
  const logFrom = sink.length;
  await line.start();
  // The greeting plays first; the caller listens to it (Gnani's greeting can take 2+ s to start).
  for (const t0 = Date.now(); !line.lastAudioAt && Date.now() - t0 < 15_000; ) await sleep(50);
  await waitAgentDone(line, 15_000);
  const turns: Turn[] = [];
  const replyOwner = new Map<string, Turn>();
  let current: Turn | null = null;
  line.onAudio = (id) => {
    if (!current) return;
    if (!replyOwner.has(id) || (replyOwner.get(id) !== current && !replyOwner.get(id)!.firstAudioAt)) replyOwner.set(id, current);
    const owner = replyOwner.get(id)!;
    // Audio before the caller finished is the agent talking over them, not an answer.
    if (!owner.voiceEndAt || Date.now() < owner.voiceEndAt) { owner.talkedOverMs += 20; return; }
    owner.replies.add(id);
    if (!owner.firstAudioAt) owner.firstAudioAt = Date.now();
  };

  for (let i = 0; i < SCRIPT.length; i++) {
    const step = SCRIPT[i];
    const turn: Turn = { step: i + 1, text: step.text, voiceEndAt: 0, replies: new Set(), llmCalls: 0, preemptiveUsed: false, talkedOverMs: 0 };
    const logStart = sink.length;
    if (step.kind === "barge") {
      // Let the agent get into its reply, then talk over it.
      const prev = turns[turns.length - 1];
      const t0 = Date.now();
      while (Date.now() - t0 < 20_000) {
        const id = line.currentReply;
        if (id && line.heardMs(id) >= step.afterHeardMs) break;
        await sleep(20);
      }
      const replyId = line.currentReply;
      const heardMs = replyId ? Math.round(line.heardMs(replyId)) : 0;
      const pcm = await voice(step.text, line.rate);
      // The drawer's browser VAD fires ~250 ms into the caller's speech; on calls the server's own VAD/STT decides.
      const speaking = line.speak(pcm);
      const bargeT = Date.now();
      current = turn;
      turn.voiceEndAt = await speaking;
      turn.bargeIn = { heardMs, stoppedAfterMs: undefined };
      // when did the agent's audio stop (calls: Twilio "clear"; drawer: our own VAD stop)
      if (path === "call") turn.bargeIn.stoppedAfterMs = line.sentClear >= bargeT ? line.sentClear - bargeT : undefined;
      else turn.bargeIn.stoppedAfterMs = 250;
      if (prev) prev.reply = (prev.reply ?? "") + " [cut off]";
    } else {
      current = turn;
      let pcm = await voice(step.text, line.rate);
      if (step.then) {
        // Both halves are synthesized before speaking, so the pause is exactly pauseMs.
        const second = await voice(step.then.text, line.rate);
        await line.speak(pcm);
        await sleep(step.then.pauseMs);
        pcm = second;
        turn.text = `${step.text} … ${step.then.pauseMs} ms … ${step.then.text}`;
      }
      turn.voiceEndAt = await line.speak(pcm);
    }
    turns.push(turn);
    // The caller waits for the agent to answer and finish (a person doesn't talk over it).
    await waitFirstAudio(turn, 25_000);
    // Before a barge-in step the caller doesn't wait for the reply to end: they cut into it.
    if (SCRIPT[i + 1]?.kind !== "barge") await waitAgentDone(line, 30_000);
    // What the server did for this turn.
    const logs = sink.slice(logStart).map((x) => x.line);
    // Reply generations only (the large prompt); the small ~1 KB prompts are the helper model's.
    turn.llmCalls = logs.filter((l) => { const m = l.match(/\[LLM\] prompt ~\d+ tokens \(system (\d+)/); return !!m && Number(m[1]) > 2500; }).length;
    const dgEnd = logs.filter((l) => l.startsWith("[DG] is_final+speech_final") || l.startsWith("[DG] UtteranceEnd"));
    if (path === "call" ? (line as CallLine).provider === "deepgram" : (line as DrawerLine).provider === "deepgram") {
      // Which Deepgram signal closed the turn: speech_final normally comes ~0.75 s after the voice ends; when it is
      // missing (or comes together with UtteranceEnd, ~1.7 s of silence later) the turn waited for the fallback.
      const sf = sink.slice(logStart).find((x) => x.line.startsWith("[DG] is_final+speech_final") && x.t >= turn.voiceEndAt);
      turn.endedBy = sf && sf.t - turn.voiceEndAt < 1400 ? "speech_final" : "utterance_end";
    } else turn.endedBy = "gnani";
    void dgEnd;
    turn.preemptiveUsed = logs.some((l) => l.includes("preemptive_turn_used") || l.includes("Preemptive turn used"));
    const lat = logs.find((l) => l.startsWith("[Latency]") && l.includes("FIRST WORD"));
    if (lat) {
      const num = (re: RegExp) => { const m = lat.match(re); return m ? Number(m[1]) : undefined; };
      turn.server = { listenMs: num(/listen (\d+)ms/), thinkMs: num(/think (-?\d+)ms/), voiceMs: num(/voice (-?\d+)ms/), firstWordMs: num(/FIRST WORD (\d+)ms/) };
    }
    if (line instanceof DrawerLine) {
      const id = [...turn.replies][0];
      if (id) turn.reply = line.replyText.get(id);
    } else {
      const r = logs.filter((l) => l.startsWith("[TelephonyStream] Reply")).pop();
      if (r) turn.reply = r.replace(/^.*?: "/, "").replace(/"$/, "");
    }
  }
  const provider = (line as any).provider;
  const sessionId = line.sessionId;
  line.end();
  await sleep(1500);
  // What the conversation memory kept of the interrupted reply.
  const { stm } = await import("../lib/memory/stm");
  const history = await stm.get(sessionId).catch(() => []);
  const cut = history.filter((u: any) => u.role === "agent" && /…$/.test(u.text)).map((u: any) => u.text);
  const heardLog = sink.slice(logFrom).map((x) => x.line).find((l) => /Caller heard \d+ ms/.test(l));
  return { path, agent: agent.key, provider, preemptive, rep, turns, interruptedStored: cut, heardLog };

  async function waitFirstAudio(turn: Turn, max: number) {
    const t0 = Date.now();
    while (!turn.firstAudioAt && Date.now() - t0 < max) await sleep(20);
  }
}

/** Until the agent's audio has finished playing and nothing new has come for a while. */
async function waitAgentDone(line: Line_, max: number) {
  const t0 = Date.now();
  await sleep(300);
  while (Date.now() - t0 < max) {
    const now = Date.now();
    if (now > line.playEnd + 700 && now - line.lastAudioAt > 1500) return;
    await sleep(50);
  }
}

// ── Report ──────────────────────────────────────────────────────────────────────────────────────────────────────
const pct = (xs: number[], p: number) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const fmt = (n: number | undefined) => (n === undefined || Number.isNaN(n) ? "   –" : `${Math.round(n)}`.padStart(5));

(async () => {
  // Log what the speech recognizer itself says (finals, speech_final, UtteranceEnd) next to the handler's own lines.
  const dg = await import("../lib/deepgram/live");
  const proto = (dg.DeepgramLiveWrapper as any).prototype;
  const orig = proto.handleTranscript;
  proto.handleTranscript = function (d: any) {
    if (d?.type === "UtteranceEnd" || d?.type === "SpeechStarted") console.log(`[DG] ${d.type}`);
    else if (d?.channel && d.is_final) console.log(`[DG] is_final${d.speech_final ? "+speech_final" : ""} "${d.channel.alternatives?.[0]?.transcript ?? ""}"`);
    return orig.call(this, d);
  };
  const results: any[] = [];
  const paths = (["drawer", "call"] as const).filter((p) => !ONLY || p === ONLY);
  say(`Live turn-latency run — ${new Date().toISOString()} — LLM ${CONFIG.llm.providers.map((p) => `${p.name}/${p.model}`).join(", ")} — ${REPS} rep(s) per cell`);
  // Interleaved (each rep runs every path and mode back to back) so all cells share the same stretch of time:
  // the LLM's own speed drifts over minutes, and running one cell after another turned that drift into a
  // fake difference between cells.
  for (let rep = 1; rep <= REPS; rep++) {
    for (const agent of AGENTS) {
      for (const preemptive of (rep % 2 ? [true, false] : [false, true])) {
        for (const path of paths) {
          say(`\n▶ ${path} · ${agent.label} · preemptive ${preemptive ? "ON" : "OFF"} · rep ${rep}`);
          try {
            const r = await conversation(path, agent, preemptive, rep);
            results.push(r);
            say(`  speech provider: ${r.provider}`);
            for (const t of r.turns) {
              const fw = t.firstAudioAt ? t.firstAudioAt - t.voiceEndAt : undefined;
              say(`  ${t.step}. first word ${fmt(fw)} ms | ${(t.endedBy ?? "").padEnd(13)} | ${t.talkedOverMs ? `TALKED OVER CALLER ${t.talkedOverMs} ms | ` : ""}replies ${t.replies.size} | LLM gens ${t.llmCalls} | ${t.preemptiveUsed ? "preemptive" : "normal    "} | think ${fmt(t.server?.thinkMs)} voice ${fmt(t.server?.voiceMs)} | "${t.text.slice(0, 48)}" → "${(t.reply ?? "").slice(0, 70)}"`);
              if (t.bargeIn) say(`     barge-in: caller cut in after hearing ${t.bargeIn.heardMs} ms; agent audio stopped ${t.bargeIn.stoppedAfterMs ?? "?"} ms after the caller started`);
            }
            say(`  interrupted reply stored: ${r.interruptedStored.length ? r.interruptedStored.map((x: string) => `"${x}"`).join(" | ") : "(none)"}`);
            if (r.heardLog) say(`  ${r.heardLog}`);
          } catch (err) {
            say(`  ERROR: ${err instanceof Error ? err.stack : err}`);
          }
          writeFileSync(`${OUT}.json`, JSON.stringify(results, null, 2));
          await sleep(2000);
        }
      }
    }
  }

  say("\n══ Summary: FIRST WORD (caller's last word → agent's first audio out), ms ══");
  say("path    agent     preemptive   n    p50    p90   mean | preemptive used | LLM gens/turn | multi-reply | talked over | slow STT end | p50 on fast STT end");
  for (const agent of AGENTS) for (const path of paths) for (const preemptive of [true, false]) {
    const rs = results.filter((r) => r.path === path && r.agent === agent.key && r.preemptive === preemptive);
    const ts = rs.flatMap((r) => r.turns).filter((t: Turn) => !t.bargeIn);
    const fw = ts.filter((t: Turn) => t.firstAudioAt).map((t: Turn) => t.firstAudioAt! - t.voiceEndAt);
    const mean = fw.reduce((a: number, b: number) => a + b, 0) / (fw.length || 1);
    const used = ts.filter((t: Turn) => t.preemptiveUsed).length;
    const gens = ts.reduce((a: number, t: Turn) => a + t.llmCalls, 0) / (ts.length || 1);
    const multi = ts.filter((t: Turn) => t.replies.size > 1).length;
    const over = ts.filter((t: Turn) => t.talkedOverMs > 0).length;
    const slow = ts.filter((t: Turn) => t.endedBy === "utterance_end").length;
    const fastFw = ts.filter((t: Turn) => t.firstAudioAt && t.endedBy !== "utterance_end").map((t: Turn) => t.firstAudioAt! - t.voiceEndAt);
    say(`${path.padEnd(7)} ${agent.key.padEnd(9)} ${(preemptive ? "ON" : "OFF").padEnd(10)} ${String(fw.length).padStart(3)} ${fmt(pct(fw, 50))}  ${fmt(pct(fw, 90))}  ${fmt(mean)} | ${String(used).padStart(3)}/${ts.length}           | ${gens.toFixed(2).padStart(5)}         | ${String(multi).padStart(5)}       | ${String(over).padStart(5)}       | ${String(slow).padStart(5)}        | ${fmt(pct(fastFw, 50))}`);
  }
  say(`\nRaw numbers: ${OUT}.json   Full server log: ${OUT}.log`);
  process.exit(0);
})();
