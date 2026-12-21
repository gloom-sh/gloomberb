import { Button, Icon, usePaneLinkMenuEntry } from "../../../../../components";
import { t, tf } from "../../../../../i18n";
import { colors } from "../../../../../theme/colors";
import { Box, Text, TextAttributes } from "../../../../../ui";

/** Quiet inline links and disclosures share a keyboard target with the pane menu. */
export function OverviewLink({ label, text = label, onPress, expanded, heading, muted, iconOnly, plain }: {
  label: string;
  text?: string;
  onPress: () => void;
  expanded?: boolean;
  heading?: boolean;
  muted?: boolean;
  iconOnly?: boolean;
  plain?: boolean;
}) {
  const action = expanded == null ? tf("Open {label}", { label }) : tf(expanded ? "Hide {label}" : "Show {label}", { label });
  usePaneLinkMenuEntry(label, action, onPress);
  const ink = muted && !expanded ? colors.textDim : colors.borderFocused;
  return <Button variant="plain" compact flush stopPropagation label={action} title={label} expanded={expanded} onPress={onPress}>
    <Box flexDirection="row" gap={1} alignItems="center">
      {!iconOnly && <Text fg={heading ? colors.textBright : ink} attributes={heading ? TextAttributes.BOLD : undefined}>{t(text)}</Text>}
      {!plain && <Icon name={expanded == null ? "open" : expanded ? "sort-up" : "chevron-down"} color={ink} />}
    </Box>
  </Button>;
}
