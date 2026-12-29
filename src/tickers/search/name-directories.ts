const recovered = new Map<string, Promise<unknown>>();

/**
 * Loads a lazy chunk so that a failed load can be tried again. A failed `import()` is remembered until the
 * app restarts: the next one fails at once, without asking the network. The retry therefore asks under a
 * new address, and its answer is kept, because the first address goes on failing.
 */
export async function importChunk<T>(path: string, load: () => Promise<T>): Promise<T> {
  const kept = recovered.get(path);
  if (kept) return kept as Promise<T>;
  try {
    return await load();
  } catch (error) {
    let retry = recovered.get(path);
    if (!retry) {
      retry = import(`${path}?retry=${Date.now()}`).catch(() => {
        recovered.delete(path);
        throw error;
      });
      recovered.set(path, retry);
    }
    return retry as Promise<T>;
  }
}

/** The A-share names. */
export function mainlandNameDirectory() {
  return importChunk("./mainland-names.chunk.js", () => import("./mainland-names.chunk.js"));
}

/** The Hong Kong share and exchange fund names. */
export function exchangeNameDirectory() {
  return importChunk("./exchange-names.chunk.js", () => import("./exchange-names.chunk.js"));
}
