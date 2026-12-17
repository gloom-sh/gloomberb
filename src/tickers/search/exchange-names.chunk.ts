import snapshot from "./exchange-names.json";
import { decodeNames } from "./name-snapshot";

export const directory = { ...snapshot, names: decodeNames(snapshot) };
