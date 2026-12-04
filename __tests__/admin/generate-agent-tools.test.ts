import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockGetUser = vi.hoisted(() => vi.fn());
const mockGenerateReply = vi.hoisted(() => vi.fn());

vi.mock("../../lib/db/server", () => ({
  createClient: vi.fn().mockImplementation(() => Promise.resolve({ auth: { getUser: mockGetUser } })),
}));
vi.mock("../../lib/agent/llm", () => ({ generateReply: mockGenerateReply }));

import { POST } from "../../app/api/admin/agents/generate/route";

// The ten built-in actions the Agent Builder Tools tab offers.
const ALL_BUILT_INS = [
  "check_appointment_availability", "book_appointment", "reschedule_appointment", "cancel_appointment", "confirm_appointment",
  "record_medication_adherence",
  "check_availability", "create_booking", "modify_booking", "cancel_booking",
];

const post = (body: unknown) => POST(new NextRequest("http://localhost/api/admin/agents/generate", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}));

describe("POST /api/admin/agents/generate — Regenerate prompt with tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    mockGenerateReply.mockResolvedValue({ usedLive: true, text: JSON.stringify({ name: "Aarti", description: "d", system_prompt: "You are Aarti.", greeting: "Hi" }) });
  });

  it("accepts all ten built-in tools (used to fail with 'invalid payload')", async () => {
    const res = await post({
      description: "Business/agent: Aarti (Test Care Coordinator)\nAgent role: follow-up",
      currentPrompt: "You are Aarti, a care coordinator at Sunshine Hospital.",
      language: "en-IN", speechProvider: "deepgram", enabledTools: ALL_BUILT_INS, knowledgeConnected: false,
    });
    const data = await res.json();
    expect(res.status, JSON.stringify(data)).toBe(200);
    expect(data.agent.system_prompt).toBe("You are Aarti.");
    const sent = mockGenerateReply.mock.calls[0][0].user as string;
    for (const id of ALL_BUILT_INS) expect(sent).toContain(`${id}:`);
  });

  it("still rejects an unknown tool id", async () => {
    const res = await post({ description: "x", enabledTools: ["delete_everything"] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid payload");
  });
});
