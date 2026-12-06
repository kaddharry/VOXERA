"use client";

import { useEffect, useRef, useState } from "react";
import { Room, RoomEvent, Track } from "livekit-client";

interface Line { id: string; who: "you" | "agent"; text: string }

export default function LivekitTestPage() {
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  const [agentId, setAgentId] = useState("");
  const [status, setStatus] = useState<"idle" | "connecting" | "live">("idle");
  const [error, setError] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [agentSpeaking, setAgentSpeaking] = useState(false);
  const roomRef = useRef<Room | null>(null);
  const audioHost = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch("/api/livekit/token").then(async (r) => {
      if (r.status === 401) return setError("Sign in to VOXERA first, then reload this page.");
      const data = await r.json();
      setAgents(data.agents ?? []);
      if (data.agents?.[0]) setAgentId(data.agents[0].id);
    }).catch(() => setError("Could not load your agents."));
    return () => { void roomRef.current?.disconnect(); };
  }, []);

  async function start() {
    setError(null);
    setLines([]);
    setStatus("connecting");
    try {
      const res = await fetch("/api/livekit/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not start the call.");
      const room = new Room();
      roomRef.current = room;
      room.on(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) audioHost.current?.appendChild(track.attach());
      });
      room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => setAgentSpeaking(speakers.some((s) => !s.isLocal)));
      room.on(RoomEvent.TranscriptionReceived, (segments, participant) => {
        const who = participant?.isLocal ? "you" : "agent";
        setLines((prev) => {
          const next = [...prev];
          for (const seg of segments) {
            const i = next.findIndex((l) => l.id === seg.id);
            if (i >= 0) next[i] = { ...next[i], text: seg.text };
            else next.push({ id: seg.id, who, text: seg.text });
          }
          return next;
        });
      });
      room.on(RoomEvent.Disconnected, () => setStatus("idle"));
      await room.connect(data.url, data.token);
      await room.localParticipant.setMicrophoneEnabled(true);
      setStatus("live");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the call.");
      setStatus("idle");
      void roomRef.current?.disconnect();
    }
  }

  function stop() {
    void roomRef.current?.disconnect();
    setStatus("idle");
  }

  return (
    <main className="mx-auto max-w-xl p-6 space-y-4">
      <h1 className="text-xl font-semibold">Talk to your agent (LiveKit engine)</h1>
      <p className="text-sm opacity-70">Uses the same VOXERA brain as phone calls, over the LiveKit engine. The worker (npm run livekit:agent) must be running.</p>
      <div className="flex gap-2">
        <select className="flex-1 rounded border px-2 py-1 bg-transparent" value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={status !== "idle"}>
          {agents.length === 0 && <option value="">No agents</option>}
          {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        {status === "idle"
          ? <button className="rounded bg-black text-white px-4 py-1 disabled:opacity-40" onClick={start} disabled={!agentId}>Start call</button>
          : <button className="rounded bg-red-600 text-white px-4 py-1" onClick={stop}>End call</button>}
      </div>
      {status !== "idle" && <p className="text-sm">{status === "connecting" ? "Connecting…" : agentSpeaking ? "Agent speaking…" : "Listening…"}</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="space-y-2">
        {lines.map((l) => (
          <p key={l.id} className={l.who === "you" ? "text-right" : ""}><span className="inline-block rounded-2xl bg-black/10 px-3 py-1.5">{l.text}</span></p>
        ))}
      </div>
      <div ref={audioHost} />
    </main>
  );
}
