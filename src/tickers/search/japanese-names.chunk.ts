import snapshot from "./japanese-names.json";

export const JAPANESE_NAMES: ReadonlyArray<readonly [string, string]> = snapshot.names as unknown as ReadonlyArray<readonly [string, string]>;
