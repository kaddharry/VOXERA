import { llm } from "@livekit/agents";

/**
 * LiveKit only generates a reply when the session has an LLM object, even if the agent overrides `llmNode`.
 * The override (handleTurn) answers every turn, so this is never actually called.
 */
export class VoxeraPlaceholderLLM extends llm.LLM {
  label(): string {
    return "voxera.handleTurn";
  }
  chat(): llm.LLMStream {
    throw new Error("VoxeraPlaceholderLLM.chat() must not be called: the agent's llmNode runs handleTurn()");
  }
}
