import { useMemo, useState } from "react";
import { usePlanAccess } from "../../../../../api-client/plan-access";
import { Button, Icon, MenuPopover } from "../../../../../components/ui";
import { SectionHeading, usePaneMenuItems } from "../../../../../components";
import { choiceDialog } from "../../../../../components/ui/choice-dialog";
import { t, tf } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { useAppSelector } from "../../../../../state/app/context";
import { colors } from "../../../../../theme/colors";
import { shortCompanyName } from "../../../../../tickers/company-name";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { useOptionalDialog } from "../../../../../ui/dialog";
import { displayWidth } from "../../../../../utils/format";
import { logFailure } from "../../../../../utils/log-failure";
import { useCloudPromptsActive } from "../../../../cloud-prompts";
import { getSharedRegistry } from "../../../../registry";
import type { OverviewFunctionLink } from "./types";

interface CompanyQuestionsProps {
  onOpen: (link: OverviewFunctionLink) => void;
  us: boolean;
  width: number;
  stacked: boolean;
  symbol: string;
  name: string;
}

/** Keep all available questions in the pane menu, even when only the first fits below the chart. */
export function CompanyQuestions({ onOpen, us, width, stacked, symbol, name }: CompanyQuestionsProps) {
  const registry = getSharedRegistry();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const prompts = useCloudPromptsActive();
  const { hasProAccess } = usePlanAccess();
  const { nativePaneChrome } = useUiCapabilities();
  const dialog = useOptionalDialog();
  const [open, setOpen] = useState(false);
  const language = useAppLanguage();
  const questions = useMemo(() => {
    if (!prompts && !hasProAccess) return [];
    const short = shortCompanyName(name);
    const company = short && displayWidth(short) <= 16 ? short : symbol;
    const compact = width < 46;
    const entries = [
      { name: "Call highlights", templateId: "earnings-calls-pane", hint: "CALLS",
        label: stacked ? (compact ? t("What changed on the call?") : t("What changed on the last earnings call?"))
          : tf("What changed on {company}’s last earnings call?", { company }) },
      ...(us ? [{ name: "Unusual options", templateId: "scanner-flow-pane", hint: "FLOW",
        label: stacked ? (compact ? t("Unusual options activity?") : t("Where is options activity unusual?"))
          : tf("Which {symbol} options stand out?", { symbol }) }] : []),
      { name: "Suppliers", templateId: "supply-chain-pane", hint: "SPLC",
        label: stacked ? (compact ? t("Which suppliers rely on it?") : t("Which suppliers depend on this company?"))
          : tf("Who supplies {company}?", { company }) },
    ];
    return entries.filter(({ templateId }) => !registry || (registry.paneTemplates?.has(templateId)
      && !registry.getDisabledPaneTemplateOwner?.(templateId, disabled)));
  }, [prompts, hasProAccess, registry, disabled, name, symbol, width, stacked, us, language]);

  usePaneMenuItems("overview:research", () => questions.map((entry) => ({
    id: entry.templateId, label: entry.label, onSelect: () => onOpen(entry),
  })), [questions, onOpen]);

  const [first, ...others] = questions;
  if (!first) return null;
  if (stacked) return (
    <Box flexDirection="column">
      <SectionHeading title={hasProAccess ? t("Company research") : t("Company research · Pro")} />
      {questions.map((entry) => (
        <Button key={entry.templateId} label={entry.label} variant="secondary" height={2}
          stopPropagation onPress={() => onOpen(entry)} />
      ))}
    </Box>
  );

  const items = others.map(({ templateId, label, hint }) => ({ id: templateId, label, hint }));
  const choose = (id: string | undefined) => {
    const link = others.find((entry) => entry.templateId === id);
    if (link) onOpen(link);
  };
  const more = () => {
    if (nativePaneChrome) setOpen(!open);
    else if (dialog) {
      choiceDialog(dialog, { title: t("More research"), choices: items })
        .then(choose).catch(logFailure("overview", "Open research choices failed"));
    }
  };
  const trigger = (
    <Button label={t("More research")} variant="plain" compact flush stopPropagation onPress={more} expanded={open}>
      <Box flexDirection="row" alignItems="center" gap={1}>
        <Text fg={colors.textDim}>{t("More")}</Text>
        <Icon name="chevron-down" color={colors.textDim} />
      </Box>
    </Button>
  );
  const room = width - (hasProAccess ? 0 : 5) - (others.length ? 9 : 0);
  const shortLabel = first.hint === "CALLS" ? t("What changed on the call?") : t(first.name);
  const label = [first.label, shortLabel, t(first.name)].find((text) => displayWidth(text) <= room) ?? first.hint;
  return (
    <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}
      style={nativePaneChrome ? { borderTop: "1px solid var(--gloom-hairline)", paddingBlock: "var(--gloom-space-xs)" } : undefined}>
      {!hasProAccess && <Text fg={colors.warning} attributes={TextAttributes.BOLD}>PRO</Text>}
      <Box flexGrow={1} flexShrink={1} minWidth={0} alignItems="flex-start">
        <Button label={first.label} title={first.label} variant="plain" flush compact stopPropagation onPress={() => onOpen(first)}>
          <Text fg={colors.text}>{label}</Text>
        </Button>
      </Box>
      {others.length > 0 && (nativePaneChrome ? (
        <MenuPopover label={t("More research")} placement="bottom-end" boundary="pane" open={open} onOpenChange={setOpen}
          trigger={trigger} items={items} onSelect={choose} />
      ) : trigger)}
    </Box>
  );
}
