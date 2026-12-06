interface ChatItemLike { type?: string; role?: string; textContent?: string; content?: unknown }
interface ChatCtxLike { items: ChatItemLike[] }

/** The caller's most recent message in LiveKit's chat context, as plain text. */
export function lastUserText(chatCtx: ChatCtxLike): string {
  for (let i = chatCtx.items.length - 1; i >= 0; i--) {
    const item = chatCtx.items[i];
    if (item.role !== "user") continue;
    if (typeof item.textContent === "string") return item.textContent.trim();
    if (Array.isArray(item.content)) return item.content.filter((c): c is string => typeof c === "string").join(" ").trim();
  }
  return "";
}
