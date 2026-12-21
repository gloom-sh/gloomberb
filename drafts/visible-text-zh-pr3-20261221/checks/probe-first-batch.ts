import { setLanguage, t, tf, tc } from "../../../src/i18n";

setLanguage("zh-CN");
const cases = {
  financialPeriod: tf("financial:{months} months ended {date}", { months: 3, date: "2026年12月31日" }),
  financialAsOf: tf("financial:As of {date}", { date: "2026年12月31日" }),
  financialMetric: t("financial:Metric"),
  dividendLoading: t("dividend:Loading"),
  dividendPayable: tf("dividend:Payable {date}", { date: "2026年12月31日" }),
  secFiled: t("Filed"),
  secOpen: t("sec:Open filing"),
  disclosureResults: tc("disclosure:", "Results"),
  genericResults: t("Results"),
};
console.log(JSON.stringify(cases, null, 2));
if (cases.financialPeriod !== "截至2026年12月31日的3个月") throw new Error("financial period translation mismatch");
if (cases.financialAsOf !== "截至2026年12月31日") throw new Error("financial as-of translation mismatch");
if (cases.secOpen !== "打开原始申报") throw new Error("SEC filing action translation mismatch");
if (cases.disclosureResults !== "业绩") throw new Error("disclosure Results context mismatch");
if (cases.genericResults !== "结果") throw new Error("generic Results translation changed");
