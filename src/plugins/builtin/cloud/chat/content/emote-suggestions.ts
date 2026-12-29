import { CHAT_EMOTES, chatEmoteText, type ChatEmote } from "../emotes";

interface ChatEmoteTrigger {
  /** Where the colon is. */
  start: number;
  end: number;
  query: string;
}

// A colon after a space or at the start, then two letters: ":p" is a face of its own.
const EMOTE_TRIGGER_RE = /(?:^|\s):([a-z]{2,12})$/i;
const MAX_EMOTE_SUGGESTIONS = 6;

/** The emote being typed after a colon, up to the cursor. */
export function detectChatEmoteTrigger(draft: string, cursorOffset: number): ChatEmoteTrigger | null {
  const cursor = Math.max(0, Math.min(cursorOffset, draft.length));
  const query = draft.slice(0, cursor).match(EMOTE_TRIGGER_RE)?.[1];
  return query ? { start: cursor - query.length - 1, end: cursor, query: query.toLowerCase() } : null;
}

/** The emotes that start with what was typed, then those that have it further in. */
export function filterEmoteSuggestions(query: string): ChatEmote[] {
  return [
    ...CHAT_EMOTES.filter((emote) => emote.startsWith(query)),
    ...CHAT_EMOTES.filter((emote) => emote.indexOf(query) > 0),
  ].slice(0, MAX_EMOTE_SUGGESTIONS);
}

/** An emoji or emote put into the draft in place of [start, end), with a space to go on after. */
export function insertChatEmoji(
  draft: string,
  range: { start: number; end: number },
  emoji: string,
): { draft: string; cursorOffset: number } {
  const before = draft.slice(0, range.start);
  // A closing colon already typed is the one the name brings along.
  const after = draft.slice(range.end).replace(/^:/, "");
  const lead = before && !/\s$/.test(before) ? " " : "";
  const tail = /^\s/.test(after) ? "" : " ";
  return {
    draft: `${before}${lead}${emoji}${tail}${after}`,
    cursorOffset: before.length + lead.length + emoji.length + 1,
  };
}

export function applyEmoteSuggestion(draft: string, trigger: ChatEmoteTrigger, emote: ChatEmote) {
  return insertChatEmoji(draft, trigger, chatEmoteText(emote));
}
