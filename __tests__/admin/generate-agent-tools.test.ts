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

  const replyShapes: Record<string, string> = {
    "real line breaks inside the prompt string": '{"name":"Aarti","description":"d","system_prompt":"You are Aarti.\n\nIdentity: care coordinator.\n\tBe warm.","greeting":"Hi"}'.replace(/\\n/g, "\n").replace(/\\t/g, "\t"),
    "a sentence before and after the JSON": 'Here is the updated agent:\n{"name":"Aarti","description":"d","system_prompt":"You are Aarti.","greeting":"Hi"}\nLet me know!',
    "a ```json fence with text around it": 'Sure!\n```json\n{"name":"Aarti","description":"d","system_prompt":"You are Aarti.","greeting":"Hi"}\n```',
    "a leaked <think> block": '<think>The user wants {a prompt}.</think>{"name":"Aarti","description":"d","system_prompt":"You are Aarti.","greeting":"Hi"}',
  };
  for (const [shape, text] of Object.entries(replyShapes)) {
    it(`parses a draft with ${shape}`, async () => {
      mockGenerateReply.mockResolvedValue({ usedLive: true, text });
      const res = await post({ description: "x", enabledTools: ALL_BUILT_INS });
      const data = await res.json();
      expect(res.status, JSON.stringify(data)).toBe(200);
      expect(data.agent.system_prompt).toMatch(/^You are Aarti\./);
    });
  }

  it("asks for a high enough output budget for long prompts", async () => {
    await post({ description: "x", currentPrompt: "y".repeat(5900) });
    expect(mockGenerateReply.mock.calls[0][0].maxOutputTokens).toBeGreaterThanOrEqual(4000);
  });

  it("explains a cut-off reply instead of a generic error", async () => {
    mockGenerateReply.mockResolvedValue({ usedLive: true, truncated: true, text: '{"name":"Aarti","system_prompt":"You are Aar' });
    const res = await post({ description: "x" });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/ran out of room/);
  });
});
