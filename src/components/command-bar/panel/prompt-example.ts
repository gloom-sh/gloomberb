/** Plain words the empty bar suggests as its placeholder, one per opening. */
const COMMAND_BAR_EXAMPLES = [
  "apple earnings",
  "NVDA chart",
  "economic calendar",
  "AAPL vs MSFT",
  "what moved today",
  "yield curve",
] as const;

let nextExampleIndex = Math.floor(Math.random() * COMMAND_BAR_EXAMPLES.length);

/** The example for this opening of the bar; the next opening gets the next one. */
export function takeCommandBarExample(): string {
  const example = COMMAND_BAR_EXAMPLES[nextExampleIndex % COMMAND_BAR_EXAMPLES.length]!;
  nextExampleIndex = (nextExampleIndex + 1) % COMMAND_BAR_EXAMPLES.length;
  return example;
}
