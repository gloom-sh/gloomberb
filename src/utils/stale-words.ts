/**
 * A footer's words for data older than it should be: `stale (23 days old)`, `过期`, `报价过期`, `已过期（23 天前）`. 已过期 after
 * a subject is a sentence that something has expired (此次登录已过期), a sign-in or an alert, which says nothing of the data.
 */
const STALE_WORDS = /\bstale\b|(?<!已)过期|(?<!\p{Script=Han})已过期/iu;

/** Whether a footer's text already says its data is stale. */
export function saysStale(text: string): boolean {
  return STALE_WORDS.test(text);
}
