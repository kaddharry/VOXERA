import type { CallEngine } from "../config";
import type { TurnLatency } from "./turn-latency";

const MAX_SAMPLES = 500;
const samples: Record<CallEngine, number[]> = { custom: [], livekit: [] };

/** Remembers one turn's final-transcript -> first-audio time for an engine (last 500 turns kept per engine). */
export function recordTurnLatency(engine: CallEngine, latency: Pick<TurnLatency, "sttToAudioMs">): void {
  if (latency.sttToAudioMs === undefined || latency.sttToAudioMs < 0) return;
  const list = samples[engine];
  list.push(latency.sttToAudioMs);
  if (list.length > MAX_SAMPLES) list.shift();
}

export interface LatencySummary { engine: CallEngine; turns: number; p50Ms: number | null; p95Ms: number | null; meanMs: number | null }

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** p50/p95 of final-transcript -> first-audio per engine, for the honest side-by-side the roadmap lacked. */
export function latencySummary(): LatencySummary[] {
  return (Object.keys(samples) as CallEngine[]).map((engine) => {
    const sorted = [...samples[engine]].sort((a, b) => a - b);
    if (!sorted.length) return { engine, turns: 0, p50Ms: null, p95Ms: null, meanMs: null };
    return { engine, turns: sorted.length, p50Ms: pct(sorted, 50), p95Ms: pct(sorted, 95), meanMs: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) };
  });
}

export function resetLatencyStats(): void {
  samples.custom.length = 0;
  samples.livekit.length = 0;
}
