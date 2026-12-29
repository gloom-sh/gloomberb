/** Words that say an account or a plan holds back what the reader wants. */
const ASKS = new RegExp([
  String.raw`\b(?:[Ss]ign(?:ing)?[ -](?:in|up)|[Ll]og in|Upgrade (?:for|to)|upgrade to (?:Gloom|Plus|Pro)|(?:Free|Pro) preview|Gloom (?:Cloud )?(?:Plus|Pro)|(?:needs?|requires?|with|on) (?:Plus|Pro))\b`,
  String.raw`登[录錄入]|[注註][册冊](?:账户|帳戶|后|後)|升[级級](?:到|至|以|后|後)|免[费費][预預][览覽]|需要 ?(?:Plus|Pro)`,
  "ログイン|サインイン|アップグレード|로그인|업그레이드",
  String.raw`[Ii]nici(?:a|ar) sesión|[Mm]ejorar? a (?:Plus|Pro)`,
].join("|"));
const OPENS_WITH_THE_ASK = /^(?:[Ss]ign (?:in|up)|[Ll]og in|[Uu]pgrade|登[录錄入]|[注註][册冊]|升[级級]|[Ii]nicia sesión)/;
/** A session that ended is the reader's to mend, not a plan to buy. */
const SESSION_ENDED = /\bsign in again\b|\breconnect\b|重新登[录錄入]|重新[连連]接/i;
const CLAUSE_BREAK = /(?<=[.!?])\s+|(?<=[。！？])|[;:]\s+|[；：，]|,\s+or\s+/;

export interface PlanPrompt {
  text: string;
  reason: "act-now" | "plan";
}

/**
 * What a sentence that asks the reader to sign in, sign up or upgrade leaves in the footer's row, whoever wrote it, a
 * server included: the clause that asks (`Sign in for the whole book`). Null for a sentence that asks for neither.
 */
export function planPrompt(sentence: string): PlanPrompt | null {
  if (!ASKS.test(sentence)) return null;
  const clauses = sentence.split(CLAUSE_BREAK).map((clause) => clause.trim().replace(/[.。]$/, ""));
  const text = clauses.length === 1 ? sentence.trim()
    : clauses.find((clause) => OPENS_WITH_THE_ASK.test(clause)) ?? clauses.find((clause) => ASKS.test(clause)) ?? sentence.trim();
  return { text, reason: SESSION_ENDED.test(sentence) ? "act-now" : "plan" };
}
