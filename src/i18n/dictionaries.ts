import { es } from "./es";
import { ja } from "./ja";
import { ko } from "./ko";
import { zhCN } from "./zh-cn";
import { zhTW } from "./zh-tw";
import type { AppLanguage } from "./languages";

export const DICTIONARIES: Record<Exclude<AppLanguage, "en">, Record<string, string>> = {
  es,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  ja,
  ko,
};
