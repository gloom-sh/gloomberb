/** Table headers read in one case everywhere, whatever case a pane wrote them in. */
export function headerCase(label: string): string {
  return label.replace(/[^Ͱ-Ͽ]+/g, (run) => run.toLocaleUpperCase());
}

/**
 * A status, a placeholder or any line that stands on its own opens with a capital, however its pane wrote it
 * (`as of 30 Sep`, `filter loaded stories`). A name or a code keeps its own spelling (`iShares`, `bp/yr`).
 */
export function sentenceStart(text: string): string {
  return /^[a-z][a-z'-]*(?=$|[\s,.:;()…])/.test(text) ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** Short words a title keeps in lower case unless they open or close it. */
const MINOR_WORDS = new Set([
  "a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "nor",
  "of", "on", "or", "per", "the", "to", "via", "vs", "with",
]);

/** Section headings read in title case, keeping parenthetical qualifiers in their written case. */
export function titleCase(label: string): string {
  return label.split(/(\([^)]*\))/).map((segment, segmentIndex) => {
    if (segmentIndex % 2 === 1) return segment;
    const parts = segment.split(/([\s/]+)/);
    const words = parts.flatMap((part, index) => (index % 2 === 0 && part ? [index] : []));
    const first = words[0];
    const last = words.at(-1);
    return parts.map((part, index) => {
      if (index % 2 === 1 || !/^[a-z][^A-Z]*$/.test(part)) return part;
      if (index !== first && index !== last && MINOR_WORDS.has(part)) return part;
      return part[0]!.toLocaleUpperCase() + part.slice(1);
    }).join("");
  }).join("");
}
