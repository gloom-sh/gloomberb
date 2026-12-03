/**
 * Whether ATTN is listed: in command-bar search, Help, `gloom catalog` and
 * search, the plugin directory and chat suggestions, and its two screener
 * fields (ATTN HRS, ATTN Z) in the EQS field and metric pickers.
 *
 * ATTN stays unlisted while the feed is inactive. Typing ATTN still opens it
 * and screens that already use its fields keep them.
 */
export const ATTENTION_LISTED = false;
