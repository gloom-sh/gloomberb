import { DialogFrame, KeyValueRow } from "../../../../components";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { Box } from "../../../../ui";
import { useDialogKeyboard, type AlertContext } from "../../../../ui/dialog";
import { isPlainKey } from "../../../../utils/keyboard";
import { displayWidth } from "../../../../utils/format";
import type { OptionsEnrichmentSnapshot } from "./enrichment-model";
import { optionsTemplate, optionsText } from "./display";

export interface AnalyticsAsOfRow {
  label: string;
  value: string;
}

/** When each input to the chain analytics was observed. */
export function analyticsAsOfRows(
  enrichment: OptionsEnrichmentSnapshot,
  language: AppLanguage = getLanguage(),
): AnalyticsAsOfRow[] {
  const unavailable = language === "zh-CN" ? optionsText("unavailable", language) : "unavailable";
  return [
    { label: optionsText("Selected", language), value: enrichment.asOf ?? unavailable },
    { label: optionsText("Adjacent", language), value: enrichment.neighbourAsOf ?? unavailable },
    { label: optionsText("Treasury", language), value: enrichment.rateAsOf.join(", ") || unavailable },
    {
      label: optionsText("Underlying mark", language),
      value: language === "zh-CN"
        ? optionsTemplate("{spot} as of {time}", {
          spot: enrichment.spot,
          time: enrichment.spotAsOf ?? optionsText("time unavailable", language),
        }, language)
        : `${enrichment.spot} as of ${enrichment.spotAsOf ?? "unavailable"}`,
    },
  ];
}

/** The footer's analytics time in full, for the keyboard and the terminal, which have no tooltip. */
export function AnalyticsAsOfDialog({
  rows,
  enrichment,
  dismiss,
}: AlertContext & { rows?: AnalyticsAsOfRow[]; enrichment?: OptionsEnrichmentSnapshot }) {
  const language = useAppLanguage();
  const shownRows = rows ?? (enrichment ? analyticsAsOfRows(enrichment, language) : []);
  useDialogKeyboard((event) => {
    if (!isPlainKey(event, "escape", "enter", "return")) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  });
  const labelWidth = Math.max(0, ...shownRows.map((row) => displayWidth(row.label))) + 2;
  const width = Math.max(40, labelWidth + Math.max(0, ...shownRows.map((row) => displayWidth(row.value))));
  return (
    <DialogFrame title={optionsText("Analytics as of", language)} onClose={dismiss}>
      <Box flexDirection="column" width={width}>
        {shownRows.map((row) => (
          <KeyValueRow key={row.label} label={row.label} labelWidth={labelWidth} value={row.value} emphasis={false} />
        ))}
      </Box>
    </DialogFrame>
  );
}
