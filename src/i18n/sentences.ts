/**
 * Reads finished sentences back to the `{placeholder}` templates they were written from, so text a model writes
 * for a report as well can be drawn from the dictionary. The first template that fits the whole sentence is
 * taken; null for any other text, which is then drawn as it is.
 */
export function sentenceReader(templates: readonly string[]): (text: string) => { template: string; params: Record<string, string> } | null {
  const readers = templates.map((template) => ({
    template,
    names: [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!),
    pattern: new RegExp(`^${template.split(/\{\w+\}/).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+?)")}$`),
  }));
  return (text) => {
    for (const { template, names, pattern } of readers) {
      const match = pattern.exec(text);
      if (match) return { template, params: Object.fromEntries(names.map((name, index) => [name, match[index + 1]!])) };
    }
    return null;
  };
}
