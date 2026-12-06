import { CONFIG, type CallEngine } from "../config";
import { supabase } from "../db/supabase";

export function parseCallEngine(value: unknown): CallEngine | null {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return v === "custom" || v === "livekit" ? v : null;
}

/** True when the LiveKit path has what it needs to place a call (the SIP endpoint LiveKit listens on). */
export function livekitConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.LIVEKIT_SIP_URI?.trim();
}

/**
 * Which engine answers this call. Order: the phone number's own setting, then the global CALL_ENGINE,
 * then "custom". "livekit" is downgraded to "custom" when LiveKit isn't configured, so a half-finished
 * setup can never leave callers on a dead line.
 */
export function resolveCallEngine(opts: { numberEngine?: unknown; globalDefault?: CallEngine; livekitReady?: boolean }): CallEngine {
  const wanted = parseCallEngine(opts.numberEngine) ?? opts.globalDefault ?? CONFIG.callEngine.default;
  if (wanted === "livekit" && !(opts.livekitReady ?? livekitConfigured())) return "custom";
  return wanted;
}

/**
 * The per-number override, or null. Best effort: a missing column (migration_v38 not applied yet) or a
 * database error returns null so routing falls back to the global setting instead of failing the call.
 */
export async function lookupNumberCallEngine(phoneNumber: string): Promise<CallEngine | null> {
  if (!phoneNumber) return null;
  try {
    const { data, error } = await supabase.from("phone_numbers").select("callEngine").eq("phoneNumber", phoneNumber).eq("active", true).maybeSingle();
    if (error) return null;
    return parseCallEngine((data as { callEngine?: unknown } | null)?.callEngine);
  } catch {
    return null;
  }
}
