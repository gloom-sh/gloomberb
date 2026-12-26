/**
 * Reads finished sentences back to the `{placeholder}` templates they were written from, so text a model writes
 * for a report as well can be drawn from the dictionary. The first template that fits the whole sentence is
 * taken; null for any other text, which is then drawn as it is. A placeholder may hold several lines: an install
 * fails with what a plugin or a tool printed.
 */
export function sentenceReader(templates: readonly string[]): (text: string) => { template: string; params: Record<string, string> } | null {
  const readers = templates.map((template) => ({
    template,
    names: [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!),
    pattern: new RegExp(`^${template.split(/\{\w+\}/).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+?)")}$`, "s"),
  }));
  return (text) => {
    for (const { template, names, pattern } of readers) {
      const match = pattern.exec(text);
      if (match) return { template, params: Object.fromEntries(names.map((name, index) => [name, match[index + 1]!])) };
    }
    return null;
  };
}
