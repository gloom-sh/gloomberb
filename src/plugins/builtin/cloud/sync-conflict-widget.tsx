import { Button } from "../../../components/ui/button";
import { t, tf } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { cloudSyncController } from "../../../sync/controller";
import { useManualLotConflict } from "../../../sync/react";
import { useThemeColors } from "../../../theme/theme-context";
import { Box, Text, useCommandBarShortcut } from "../../../ui";

/**
 * Persistent status bar indicator whenever Cloud sync pauses on an ambiguous manual-lot conflict.
 * Pressing it (or running Review Sync Conflict) re-opens the scoped review dialog.
 */
export function CloudSyncConflictStatusWidget() {
  useAppLanguage();
  const colors = useThemeColors();
  const conflict = useManualLotConflict();
  const commandBarKey = useCommandBarShortcut();
  if (!conflict) return null;

  const count = conflict.scopes.length;
  const label = count > 1 ? tf("Sync conflict ({count})", { count }) : t("Sync conflict");
  const title = tf("Review portfolio lot conflict ({key}, then {command})", {
    key: commandBarKey,
    command: "Review Sync Conflict",
  });

  return (
    <Box flexDirection="row" alignItems="center" flexShrink={0} paddingRight={1}>
      <Button
        label={label}
        title={title}
        variant="plain"
        compact
        stopPropagation
        onPress={() => { cloudSyncController.reopenManualLotConflict(); }}
      >
        <Text fg={colors.warning} selectable={false}>{label}</Text>
      </Button>
    </Box>
  );
}
