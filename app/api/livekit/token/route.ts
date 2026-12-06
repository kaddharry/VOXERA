import { NextRequest, NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { AccessToken } from "livekit-server-sdk";
import { RoomAgentDispatch, RoomConfiguration } from "@livekit/protocol";
import { createClient } from "../../../../lib/db/server";
import { getAgentForTenant, getTenantIdForUser, listAgentsForTenant } from "../../../../lib/db/agents";
import { CONTEXT_ATTRIBUTE, encodeContextHeader } from "../../../../lib/livekit/call-context";

export const dynamic = "force-dynamic";

/** GET: the signed-in tenant's agents, for the test page's picker. */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const tenantId = await getTenantIdForUser(supabase, user.id);
  const agents = tenantId ? await listAgentsForTenant(supabase, tenantId) : [];
  return NextResponse.json({ agents: agents.map((a) => ({ id: a.id, name: a.name })) });
}

/**
 * POST { agentId, patientId? }: a short-lived LiveKit token that puts the signed-in user in a fresh room and
 * dispatches the VOXERA agent worker to it, pre-told which agent to be. Only the tenant's own agents are allowed.
 */
export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret } = process.env;
  if (!url || !apiKey || !apiSecret) return NextResponse.json({ error: "LiveKit is not configured (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET)." }, { status: 503 });

  const body = await req.json().catch(() => ({}));
  const agentId = String(body.agentId ?? "");
  const patientId = body.patientId ? String(body.patientId) : undefined;
  const tenantId = await getTenantIdForUser(supabase, user.id);
  if (agentId) {
    const agent = tenantId ? await getAgentForTenant(supabase, agentId, tenantId) : null;
    if (!agent) return NextResponse.json({ error: "The LiveKit engine can only test your own agents. Pick one of yours (not the demo agent)." }, { status: 400 });
  }
  if (patientId) {
    const { data: patient } = await supabase.from("patients").select("id").eq("id", patientId).eq("clientId", user.id).maybeSingle();
    if (!patient) return NextResponse.json({ error: "That patient isn't in your roster." }, { status: 400 });
  }

  const token = new AccessToken(apiKey, apiSecret, {
    identity: `test-${user.id.slice(0, 8)}-${nanoid(6)}`,
    ttl: "10m",
    attributes: { [CONTEXT_ATTRIBUTE]: encodeContextHeader({ clientId: user.id, agentId, patientId, caller: "web-test" }) },
  });
  token.addGrant({ roomJoin: true, room: `test-${nanoid(10)}`, canPublish: true, canSubscribe: true });
  token.roomConfig = new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: process.env.LIVEKIT_AGENT_NAME || "voxera-agent" })] });

  return NextResponse.json({ token: await token.toJwt(), url });
}
