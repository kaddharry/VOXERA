# VOXERA LiveKit calling engine — setup

**For:** the person turning on the second calling engine (LiveKit Agents) next to the existing Twilio Media Stream pipeline.
**Recommended hosting:** LiveKit Cloud. A self-hosted appendix is at the end.
**Never paste real keys into this document, a chat, or a screenshot.**

---

## A. What this is

VOXERA now has two calling engines. A call goes to exactly one of them.

| Engine | Path | Who handles audio, silence detection, interruptions |
|---|---|---|
| `custom` (default) | Twilio → `<Stream>` WebSocket → `lib/telephony/stream-handler.ts` | This app, in one Node process |
| `livekit` | Twilio → SIP trunk → LiveKit → agent worker `lib/livekit/agent.ts` | LiveKit (Silero VAD, turn-taking, Deepgram plugin) |

Both call the same `handleTurn()` in `lib/agent/orchestrator.ts`, so emotion detection, memory, care-plan context, tools and guard rails behave identically. Only the transport and turn-taking differ.

```
 Phone ─ Twilio ─ POST /api/telephony/incoming ─ picks engine
                      │ custom                      │ livekit
                      ▼                             ▼
        <Connect><Stream> WSS               <Dial><Sip> ─▶ LiveKit SIP ─▶ room
        stream-handler.ts                                                 │
                                                          agent worker (npm run livekit:agent)
                                                          Deepgram STT/TTS plugin + Silero VAD
                                                          llmNode ─▶ handleTurn()
```

## B. Choosing the engine

Order of precedence for each call:

1. The phone number's own setting: `phone_numbers.callEngine` (`custom`, `livekit`, or empty).
2. The global `CALL_ENGINE` environment variable.
3. `custom`.

Safety nets: any value other than `livekit` means `custom`; and `livekit` falls back to `custom` when `LIVEKIT_SIP_URI` is not set, so a half-finished setup cannot leave callers on a dead line.

Set one number (needs `sql/migration_v38.sql` applied first):

```bash
curl -X PATCH https://YOUR-APP/api/settings/phone-numbers \
  -H 'Content-Type: application/json' --cookie "<your logged-in session cookie>" \
  -d '{"id": 1, "callEngine": "livekit"}'
```

Send `"callEngine": null` to follow the global setting again. To flip everything at once set `CALL_ENGINE=livekit` and redeploy. **Roll back by setting it to `custom` (or unsetting it).**

## C. One-time setup (LiveKit Cloud)

1. **Create a LiveKit Cloud project** at cloud.livekit.io. From *Settings* copy: the WebSocket URL, an API key + secret, and the **SIP URI** (`sip:xxxx.sip.livekit.cloud`).
2. **Apply the database migration:** run `sql/migration_v38.sql` in the Supabase SQL editor.
> **No `lk` CLI?** `npx tsx --env-file=.env.local scripts/livekit_sip_setup.ts +1555... ` creates steps 3 and 4 (trunk + dispatch rule) via the SDK, idempotently, and writes generated SIP credentials to the file in `SIP_CREDS_OUT`.

3. **Create the LiveKit inbound trunk.** Install the `lk` CLI and run `lk cloud auth`, then create `inbound-trunk.json`:
   ```json
   { "trunk": { "name": "voxera-twilio-inbound", "numbers": ["+15551234567"],
                "headers_to_attributes": { "X-Voxera-Ctx": "voxera.ctx" } } }
   ```
   ```bash
   lk sip inbound create inbound-trunk.json --auth-user <choose-a-user> --auth-pass <choose-a-password>
   ```
   Use your Twilio number(s) in `numbers`. The `headers_to_attributes` line is how the webhook's routing details (tenant, agent, patient) reach the worker; if your LiveKit version rejects that field, the worker falls back to looking the tenant and agent up from the dialed number (inbound calls only; outbound calls then lose `patientId`).
4. **Create the dispatch rule** so every call gets its own room and our agent:
   ```json
   { "dispatch_rule": { "rule": { "dispatch_rule_individual": { "room_prefix": "call-" } },
                        "name": "voxera-calls",
                        "room_config": { "agents": [ { "agent_name": "voxera-agent" } ] } } }
   ```
   ```bash
   lk sip dispatch create dispatch-rule.json --trunks "<trunk id from the previous step>"
   ```
   `agent_name` must equal `LIVEKIT_AGENT_NAME` (default `voxera-agent`).
5. **Twilio side.** VOXERA places the call to LiveKit with `<Dial><Sip>` (TwiML), so your number's voice webhook stays pointed at `/api/telephony/incoming` and **no Twilio Elastic SIP trunk is needed for this setup**. The SIP username/password you chose in step 3 go into `LIVEKIT_SIP_USERNAME` / `LIVEKIT_SIP_PASSWORD`.
   - Limitation: TwiML-based SIP does not support SIP REFER (call transfer) or outbound dialing from LiveKit. VOXERA's outbound calls still start from Twilio and come back to the webhook, so they work.
   - If you later need REFER/transfers, switch to a Twilio Elastic SIP trunk (origination URI = your LiveKit SIP URI) and point the number at the trunk instead of the webhook; the worker needs no change. Note Twilio Elastic SIP cannot answer digest-auth challenges, so use IP allow-listing there.
6. **Set the environment variables** (web app *and* worker):

   | Variable | Where | Value |
   |---|---|---|
   | `CALL_ENGINE` | web app | `custom` until you are ready, then `livekit` |
   | `LIVEKIT_SIP_URI` | web app | `sip:xxxx.sip.livekit.cloud` |
   | `LIVEKIT_SIP_USERNAME`, `LIVEKIT_SIP_PASSWORD` | web app | the trunk's auth |
   | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | worker | from LiveKit Settings |
   | `LIVEKIT_AGENT_NAME` | worker | `voxera-agent` (must match the dispatch rule) |
   | `LIVEKIT_MIN_ENDPOINTING_MS` | worker | `400` (lower = faster, may cut in on a pause) |
   | `DEEPGRAM_API_KEY` | worker | same key the web app uses |
   | Supabase, LLM keys (`GROQ_API_KEYS`, …) | worker | same values as the web app — the worker runs `handleTurn()` itself |

7. **The worker starts with the backend.** `custom-server.ts` starts the LiveKit agent worker as a child process whenever `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` are set in the **backend's** environment (the container/host that runs `custom-server.ts`, not Vercel's web functions), and restarts it if it crashes. Deploying the backend therefore deploys the agent. Look for `[LiveKit] agent worker started` in the logs, and for `registered worker` from LiveKit.
   - The Docker image now uses Node 24 (the version the worker was tested on). Allow roughly 300-500 MB extra memory per backend task for the worker (VAD model).
   - **On Vercel (this project):** the worker runs as a **Vercel Daemon** declared in `vercel.json` (`daemons.livekit_agent`, image from `Dockerfile.livekit-worker`, region `iad1`, the region Vercel documents for daemons; `bom1` is not confirmed as a daemon region). Vercel's web functions never run `custom-server.ts`, so the auto-start above does not apply there. Daemons are in public beta and **start only on production deployments, never previews**; the `LIVEKIT_*`, Supabase, Deepgram and LLM variables must be set for the **Production** environment. Check `vercel daemons ls` / the project's **Daemons** tab for the instance, and Logs (source `daemon`) for `registered worker`. Hobby teams get only 420 GB-hours of provisioned memory a month, which a continuously running 2 GiB worker uses up in about 9 days, after which Vercel stops the daemon; always-on needs Pro.
   - To run the worker on its own host instead, set `LIVEKIT_WORKER=off` on the backend and run `npm run livekit:agent` there. Locally: `npm run livekit:agent:dev`.
   - If the web app is only on Vercel and the backend is somewhere else, set the three `LIVEKIT_*` values in **both** places.

## D. Test it

1. Leave `CALL_ENGINE=custom`, set one test number to `livekit` (section B), call it.
2. Watch the worker log: `call_started` with the `callSid`, then `[Latency] engine=livekit …` after each reply.
3. If the call connects but the agent is silent, run `lk room list` and `lk room participants list <room>`; the SIP participant should have attributes `sip.twilio.callSid` and `voxera.ctx`. No room at all = the trunk or dispatch rule did not match (check the trunk `numbers` and the SIP username/password).

## E. Measuring latency honestly

Both engines log, for every reply, the same number: **`STT→AUDIO` — from the moment the final transcript exists to the moment the first audio frame of the reply is sent.** It is `sttToAudioMs` in `lib/realtime/turn-latency.ts`, also emitted as the `latency` live event (with `engine: "custom" | "livekit"`) and tracked per engine in `lib/realtime/latency-stats.ts` (`latencySummary()` returns turns, p50, p95 and mean).

```bash
grep "\[Latency\] engine=" app.log | sed -E 's/.*engine=([a-z]+).*STT→AUDIO ([0-9]+)ms.*/\1 \2/'
```

What it does and does not include — read before comparing numbers:

- **Included:** the extra normalisation LLM call on mixed-script turns, memory/emotion work, the LLM fallback chain, TTS time to first audio.
- **Not included:** the caller's own speech, and the end-of-speech wait. The custom engine waits `CONFIG.stt.completeHoldMs`–`incompleteHoldMs` (450–1500 ms) after the last word; the livekit engine waits `LIVEKIT_MIN_ENDPOINTING_MS` (400 ms) plus Deepgram's own endpointing. The custom engine also logs `FIRST WORD`, which adds that wait back (`firstWordMs`). Compare end-to-end by also comparing the wait settings.
- On the livekit engine, "first audio frame" is the first frame leaving the TTS stage into LiveKit's audio output; network delivery to the phone adds a few tens of ms that neither engine can see.
- **No sub-second claim is made in this repo.** The worker was verified by unit tests and type-checking only; it has not been run against a live LiveKit project. Run the comparison on your own test calls (aim for at least 30 turns per engine, same agent, same LLM provider) and judge from the p50/p95.
- The old `VOXERA_ROADMAP.md` "3–5 s" figure is the orchestrator's internal `handleTurn()` time only. Don't compare it with these numbers.

## F. What differs on the livekit engine (v1)

- **Voice:** Deepgram only (Aura voice from the agent's `voice_persona`). Agents using Gnani or a cloned ElevenLabs voice should stay on `custom` — set those numbers to `custom`.
- **Preemptive turns are off:** `handleTurn()` writes memory and may run tools, so it only runs once the caller has finished.
- **Barge-in** is LiveKit's: when the caller speaks, the in-flight reply is cancelled. The partial-reply note (`recordInterruptedReply`) is not written yet, so after an interruption the agent's history holds the full intended reply rather than the part the caller heard.
- **No acoustic or voice-based emotion** (the worker does not pass raw audio); text emotion, memory and policy are unchanged.
- **Post-call work** (summary, follow-ups) runs from the Twilio status webhook as before; the worker records the call's `sessionId` on `call_logs` and releases the call slot when the room closes.

## G. Rolling back

Set `CALL_ENGINE=custom` (or unset it) and set any number with an explicit `livekit` override back to `custom`/empty. No data changes are needed; the worker can simply be stopped.

## H. Appendix — self-hosted LiveKit

Run `livekit-server` and `livekit-sip` (Docker or Kubernetes) with Redis, a public IP, TCP 5060/5061 + UDP 10000–20000 for SIP/RTP and 443/7881 for LiveKit. Then everything above is identical except: `LIVEKIT_URL` is your own `wss://` host, the key/secret come from your `livekit.yaml`, and `LIVEKIT_SIP_URI` is `sip:<your-sip-host>`. Create the trunk and dispatch rule with `lk` pointed at your server (`--url`, `--api-key`, `--api-secret`). You own scaling, TLS and upgrades; expect to put the SIP host close to Twilio's region or you will lose the latency this engine exists to win.
