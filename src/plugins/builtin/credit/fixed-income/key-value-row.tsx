import { KeyValueRow as KitKeyValueRow, type KeyValueRowProps } from "../../../../components";
import { fixedIncomeText } from "./display";

/** The kit's row with its label in the Fixed Income views' own words. */
export function KeyValueRow({ label, ...row }: KeyValueRowProps) {
  return <KitKeyValueRow {...row} label={fixedIncomeText(label)} />;
}
