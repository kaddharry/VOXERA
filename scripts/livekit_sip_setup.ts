/**
 * Idempotently create the LiveKit SIP inbound trunk + dispatch rule VOXERA needs
 * for phone calls (replaces the `lk sip ...` steps in docs/LIVEKIT_SETUP.md).
 *
 *   npx tsx --env-file=.env.local scripts/livekit_sip_setup.ts +15551234567 [+1555...]
 *
 * Needs LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET. Reuses
 * LIVEKIT_SIP_USERNAME / LIVEKIT_SIP_PASSWORD when set, otherwise generates them
 * and writes them to the file named by SIP_CREDS_OUT (never printed).
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { SipClient } from "livekit-server-sdk";

const TRUNK_NAME = "voxera-twilio-inbound";
const RULE_NAME = "voxera-calls";

async function main() {
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) throw new Error("LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET required");
  const numbers = process.argv.slice(2).filter((n) => n.startsWith("+"));
  if (!numbers.length) throw new Error("pass at least one E.164 number, e.g. +15551234567");
  const agentName = process.env.LIVEKIT_AGENT_NAME?.trim() || "voxera-agent";
  const user = process.env.LIVEKIT_SIP_USERNAME || "voxera";
  const pass = process.env.LIVEKIT_SIP_PASSWORD || randomBytes(18).toString("base64url");

  const sip = new SipClient(LIVEKIT_URL.replace(/^wss:/, "https:"), LIVEKIT_API_KEY, LIVEKIT_API_SECRET);

  let trunk = (await sip.listSipInboundTrunk()).find((t) => t.name === TRUNK_NAME);
  if (!trunk) {
    trunk = await sip.createSipInboundTrunk(TRUNK_NAME, numbers, {
      authUsername: user,
      authPassword: pass,
      headersToAttributes: { "X-Voxera-Ctx": "voxera.ctx" },
    });
    console.log("created trunk", trunk.sipTrunkId);
  } else console.log("trunk exists", trunk.sipTrunkId, "(left unchanged; numbers:", trunk.numbers.join(","), ")");

  const rules = await sip.listSipDispatchRule();
  if (!rules.find((r) => r.name === RULE_NAME)) {
    const { RoomConfiguration, RoomAgentDispatch } = await import("@livekit/protocol");
    const rule = await sip.createSipDispatchRule(
      { type: "individual", roomPrefix: "call-" },
      {
        name: RULE_NAME,
        trunkIds: [trunk.sipTrunkId],
        roomConfig: new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName })] }),
      },
    );
    console.log("created dispatch rule", rule.sipDispatchRuleId);
  } else console.log("dispatch rule exists");

  if (process.env.SIP_CREDS_OUT && !process.env.LIVEKIT_SIP_PASSWORD) {
    writeFileSync(process.env.SIP_CREDS_OUT, `LIVEKIT_SIP_USERNAME=${user}\nLIVEKIT_SIP_PASSWORD=${pass}\n`, { mode: 0o600 });
    console.log("credentials written to", process.env.SIP_CREDS_OUT);
  }
}
main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
