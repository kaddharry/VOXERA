import { nanoid } from "nanoid";
import { supabase } from "../db/supabase";

/** Everything the voice agent needs to know about one phone call, however the call reached LiveKit. */
export interface LivekitCallContext {
  callSid: string;
  sessionId: string;
  userId: string;
  clientId: string;
  callerNumber: string;
  agentId?: string;
  patientId?: string;
}

/** SIP header Twilio sends with the call; LiveKit maps it to a participant attribute (see docs/LIVEKIT_SETUP.md). */
export const CONTEXT_HEADER = "X-Voxera-Ctx";
export const CONTEXT_ATTRIBUTE = "voxera.ctx";

interface HeaderPayload { clientId?: string; agentId?: string; patientId?: string; caller?: string }

/** Routing details the incoming webhook already resolved, packed into one SIP-header-safe string. */
export function encodeContextHeader(payload: HeaderPayload): string {
  const clean = Object.fromEntries(Object.entries(payload).filter(([, v]) => !!v));
  return Buffer.from(JSON.stringify(clean), "utf8").toString("base64url");
}

export function decodeContextHeader(value: string | undefined): HeaderPayload {
  if (!value) return {};
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return { clientId: str(parsed.clientId), agentId: str(parsed.agentId), patientId: str(parsed.patientId), caller: str(parsed.caller) };
  } catch {
    return {};
  }
}

export interface ContextLookups {
  /** Routing for an inbound call from the dialed number, used when the header didn't arrive. */
  byDialedNumber(number: string): Promise<{ clientId?: string; agentId?: string } | null>;
}

const dbLookups: ContextLookups = {
  async byDialedNumber(number) {
    const { data } = await supabase.from("phone_numbers").select("clientId, agentId").eq("phoneNumber", number).eq("active", true).maybeSingle();
    return data ? { clientId: data.clientId ?? undefined, agentId: data.agentId ?? undefined } : null;
  },
};

/**
 * Builds the call context from the SIP participant's attributes. Prefers the header the webhook set (it carries
 * outbound-call details such as patientId); falls back to the dialed number, then DEFAULT_CLIENT_ID.
 */
export async function resolveCallContext(attrs: Record<string, string>, lookups: ContextLookups = dbLookups): Promise<LivekitCallContext> {
  const header = decodeContextHeader(attrs[CONTEXT_ATTRIBUTE]);
  const callSid = attrs["sip.twilio.callSid"] || attrs["sip.callID"] || `lk-${nanoid(10)}`;
  const callerNumber = header.caller || attrs["sip.phoneNumber"] || "unknown";
  let clientId = header.clientId;
  let agentId = header.agentId;
  let patientId = header.patientId;
  // A browser/playground participant has no SIP attributes: let a developer pick the VOXERA agent to talk to.
  const isSip = Object.keys(attrs).some((k) => k.startsWith("sip."));
  if (!isSip && !clientId) {
    agentId ??= process.env.LIVEKIT_TEST_AGENT_ID || undefined;
    patientId ??= process.env.LIVEKIT_TEST_PATIENT_ID || undefined;
  }
  if (!clientId) {
    const dialed = attrs["sip.trunkPhoneNumber"];
    const row = dialed ? await lookups.byDialedNumber(dialed).catch(() => null) : null;
    clientId = row?.clientId;
    agentId ??= row?.agentId;
  }
  return {
    callSid,
    sessionId: `tel-${nanoid(12)}`,
    userId: `caller-${callerNumber.replace(/\D/g, "")}`,
    clientId: clientId || process.env.DEFAULT_CLIENT_ID || "demo",
    callerNumber,
    agentId,
    patientId,
  };
}
