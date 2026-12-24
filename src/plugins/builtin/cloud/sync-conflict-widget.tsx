import { Button } from "../../../components/ui/button";
import { t } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { cloudSyncController } from "../../../sync/controller";
import { useManualLotConflict } from "../../../sync/react";
import { useThemeColors } from "../../../theme/theme-context";
import { Box, Text } from "../../../ui";

/** In the status bar while sync is paused on a lot conflict; pressing it, or running Review Sync Conflict, asks again. */
export function CloudSyncConflictStatusWidget() {
  useAppLanguage();
  const colors = useThemeColors();
  const conflict = useManualLotConflict();
  if (!conflict) return null;

  const count = conflict.scopes.length;
  const label = count > 1 ? `${t("Sync conflict")} (${count})` : t("Sync conflict");
  return (
    <Box flexDirection="row" alignItems="center" flexShrink={0} paddingRight={1}>
      <Button
        label={label}
        title={t("Sync is paused. Choose which lots to keep.")}
        variant="plain"
        compact
        stopPropagation
        onPress={() => cloudSyncController.reopenManualLotConflict()}
      >
        <Text fg={colors.warning} selectable={false}>{label}</Text>
      </Button>
    </Box>
  );
}
