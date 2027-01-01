import { DICTIONARIES } from "../src/i18n/dictionaries";

/**
 * Ship an English key once when every language translates it. Keep the
 * remaining entries with their own language so a missing key stays missing.
 * The app gets the same synchronous dictionaries before its first lookup.
 */
export function webDictionaryFiles(): Record<string, string> {
  const entries = Object.entries(DICTIONARIES);
  const keys = Object.keys(entries[0]![1]).filter((key) =>
    key !== "__proto__" && entries.every(([, dictionary]) => Object.hasOwn(dictionary, key)));
  const shared = new Set(keys);
  const columns = Object.fromEntries(entries.map(([language, dictionary]) =>
    [language, keys.map((key) => dictionary[key])]));
  const rest = Object.fromEntries(entries.map(([language, dictionary]) =>
    [language, Object.fromEntries(Object.entries(dictionary).filter(([key]) => !shared.has(key)))]));
  const data = JSON.stringify([keys, columns, rest]);
  return {
    [import.meta.resolveSync("../src/i18n/dictionaries")]: `
      const [keys, columns, dictionaries] = JSON.parse(${JSON.stringify(data)});
      for (const [language, values] of Object.entries(columns)) {
        const dictionary = dictionaries[language];
        for (let i = 0; i < keys.length; i++) dictionary[keys[i]] = values[i];
      }
      export { dictionaries as DICTIONARIES };
    `,
  };
}
