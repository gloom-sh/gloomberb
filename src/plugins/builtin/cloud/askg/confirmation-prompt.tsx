import { t, tf } from "../../../../i18n";
import {
  Box,
  Text,
  TextAttributes,
} from "../../../../ui";
import {
  Button,
} from "../../../../components";
import { RemoteUiScope } from "../../../../remote/semantic-tree";
import { ASKG_PROMPT_SCOPE } from "../terminal-relay/policy";
import { useThemeColors } from "../../../../theme/theme-context";
import { truncateWithEllipsis } from "../../../../utils/text-wrap";
import {
  formatCellValue,
  type ASKGToolRow,
} from "./model";
import type { JsonValue } from "./protocol";
import { toolTitle } from "./tool-display";
import { ClippedText } from "../../../../components/ui/display";

export function changeLabel(row: ASKGToolRow): string {
  if (row.writeTier === "read") return t("changes data");
  if (row.writeTier === "ui-write") return t("changes layout");
  if (row.writeTier === "user-data") return t("changes your data");
  return t("changes broker");
}

export function previewLines(preview: JsonValue | undefined): string[] {
  if (preview == null) return [];
  if (typeof preview === "string") return preview.split("\n");
  if (typeof preview === "number" || typeof preview === "boolean") return [String(preview)];
  if (Array.isArray(preview)) return preview.map((entry) => formatCellValue(entry));
  return Object.entries(preview).map(([key, value]) => `${key}: ${formatCellValue(value)}`);
}

/**
 * Rows the confirmation's preview always gets. It takes every line it has
 * while the conversation keeps its slice, so an order shows its size and
 * price, not only its symbol and side.
 */
export const MIN_PREVIEW_LINES = 4;

export function confirmationPreviewRows(row: ASKGToolRow, room: number): number {
  return Math.min(previewLines(row.preview).length, Math.max(MIN_PREVIEW_LINES, room));
}

/** The title row, then the preview, then the buttons under a blank row. */
export function confirmationBlockHeight(previewRows: number): number {
  return 3 + previewRows;
}

export function ConfirmationPrompt({
  row,
  previewRows,
  width,
  onApprove,
  onDecline,
}: {
  row: ASKGToolRow;
  previewRows: number;
  width: number;
  onApprove: () => void;
  onDecline: () => void;
}) {
  const colors = useThemeColors();
  const lines = previewLines(row.preview).slice(0, previewRows);
  return (
    // Marked so no assistant's UI call can press Approve here (terminal-relay/policy.ts).
    <RemoteUiScope scope={ASKG_PROMPT_SCOPE}>
      <Box
        flexDirection="column"
        flexShrink={0}
        paddingX={1}
        height={confirmationBlockHeight(lines.length)}
        backgroundColor={colors.panel}
      >
        <Box flexDirection="row" height={1}>
          {row.confirmTitle ? (
            // A UI action: the control it presses, by label and role.
            <ClippedText fg={colors.warning} attributes={TextAttributes.BOLD} text={tf("{action}?", { action: row.confirmTitle })} width={Math.max(10, width - 2)} cut={truncateWithEllipsis} />
          ) : (
            <>
              <Text fg={colors.warning} attributes={TextAttributes.BOLD}>{tf("Approve {tool}?", { tool: toolTitle(row.name) })}</Text>
              <Text fg={colors.textDim}>
                {`  ${changeLabel(row)}${row.argumentSummary ? ` · ${row.argumentSummary}` : ""}`}
              </Text>
            </>
          )}
        </Box>
        {lines.map((line, index) => (
          <Box key={index} height={1}>
            <ClippedText fg={colors.text} text={line} width={Math.max(10, width - 2)} cut={truncateWithEllipsis} />
          </Box>
        ))}
        <Box flexDirection="row" height={2} paddingTop={1}>
          <Button label="Approve" variant="primary" shortcut="y" onPress={onApprove} />
          <Box width={2} />
          <Button label="Decline" shortcut="n" onPress={onDecline} />
        </Box>
      </Box>
    </RemoteUiScope>
  );
}
