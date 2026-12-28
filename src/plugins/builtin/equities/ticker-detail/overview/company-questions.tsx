import { useCallback, useMemo, useState } from "react";
import { usePlanAccess } from "../../../../../api-client/plan-access";
import { Button, Icon, MenuPopover } from "../../../../../components/ui";
import { usePaneMenuItems } from "../../../../../components";
import { choiceDialog } from "../../../../../components/ui/choice-dialog";
import { t, tf } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { useAppSelector } from "../../../../../state/app/context";
import { colors } from "../../../../../theme/colors";
import { shortCompanyName } from "../../../../../tickers/company-name";
import { Box, Text, useUiCapabilities } from "../../../../../ui";
import { useOptionalDialog } from "../../../../../ui/dialog";
import { displayWidth } from "../../../../../utils/format";
import { logFailure } from "../../../../../utils/log-failure";
import { useCloudPromptsActive } from "../../../../cloud-prompts";
import { usePluginAppActions } from "../../../../runtime";
import { getSharedRegistry } from "../../../../registry";
import type { OverviewFunctionLink } from "./types";

interface CompanyQuestionsProps {
  onOpen: (link: OverviewFunctionLink) => void;
  us: boolean;
  width: number;
  driver?: { term: string; year: number };
  pe?: string;
  symbol: string;
  name: string;
}

/** Keep all available questions in the pane menu, even when only the first fits in Overview. */
export function CompanyQuestions({ onOpen, us, width, driver, pe, symbol, name }: CompanyQuestionsProps) {
  const { createPaneFromTemplate } = usePluginAppActions();
  const open = useCallback((link: OverviewFunctionLink) => {
    if (driver && link.templateId === "earnings-calls-pane") {
      createPaneFromTemplate(link.templateId, { symbol, preset: {
        quarter: `${driver.year}Q4`, reader: "transcript", find: driver.term,
      } });
    } else onOpen(link);
  }, [createPaneFromTemplate, driver?.term, driver?.year, onOpen, symbol]);
  const registry = getSharedRegistry();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const prompts = useCloudPromptsActive();
  const { hasProAccess } = usePlanAccess();
  const { nativePaneChrome } = useUiCapabilities();
  const dialog = useOptionalDialog();
  const [menuOpen, setOpen] = useState(false);
  const language = useAppLanguage();
  const questions = useMemo(() => {
    const band = pe ? [{ name: "P/E Band", templateId: "pe-band-pane", hint: "PEB",
      label: tf("Is a {pe}× P/E high for {symbol}?", { pe, symbol }) }] : [];
    const short = shortCompanyName(name);
    const company = short && displayWidth(short) <= 16 ? short : symbol;

    const entries = !prompts && !hasProAccess ? band : [
      ...band,
      { name: "Call highlights", templateId: "earnings-calls-pane", hint: "CALLS",
        label: driver ? tf("Find {term} in the Q4 call", { term: driver.term })
          : tf("What changed on {company}’s last earnings call?", { company }) },
      ...(us ? [{ name: "Unusual options", templateId: "scanner-flow-pane", hint: "FLOW",
        label: tf("Which {symbol} options stand out?", { symbol }) }] : []),
      { name: "Suppliers", templateId: "supply-chain-pane", hint: "SPLC",
        label: tf("Who supplies {company}?", { company }) },
    ];
    return entries.filter(({ templateId }) => !registry || (registry.paneTemplates?.has(templateId)
      && !registry.getDisabledPaneTemplateOwner?.(templateId, disabled)));
  }, [pe, prompts, hasProAccess, registry, disabled, name, symbol, driver?.term, us, language]);

  usePaneMenuItems("overview:research", () => questions.map((entry) => ({
    id: entry.templateId, label: entry.label, onSelect: () => open(entry),
  })), [questions, open]);

  const [first, ...others] = questions;
  if (!first) return null;
  const items = others.map(({ templateId, label, hint }) => ({ id: templateId, label, hint }));
  const choose = (id: string | undefined) => {
    const link = others.find((entry) => entry.templateId === id);
    if (link) open(link);
  };
  const more = () => {
    if (nativePaneChrome) setOpen(!menuOpen);
    else if (dialog) {
      choiceDialog(dialog, { title: t("More research"), choices: items })
        .then(choose).catch(logFailure("overview", "Open research choices failed"));
    }
  };
  const trigger = (
    <Button label={t("More research")} variant="plain" compact flush stopPropagation onPress={more} expanded={menuOpen}>
      <Box flexDirection="row" alignItems="center" gap={1}>
        <Text fg={colors.textDim}>{t("More")}</Text>
        <Icon name="chevron-down" color={colors.textDim} />
      </Box>
    </Button>
  );
  const band = first.hint === "PEB";
  const pro = !band && !hasProAccess;
  const room = width - (pro ? 5 : 0) - (others.length ? 9 : 0);
  const shortLabel = first.hint === "CALLS" ? (driver ? t("Search the Q4 call") : t("What changed on the call?")) : t(first.name);
  // The function the question opens, measured as it reads, with the gaps and icon beside it.
  const target = t(first.name);
  const showTarget = band && displayWidth(first.label) + displayWidth(target) + 4 <= room;
  const label = [first.label, shortLabel, t(first.name)].find((text) => displayWidth(text) <= room) ?? first.hint;
  return (
    <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
      {pro && <Icon name="lock" color={colors.textDim} />}
      <Box flexGrow={1} flexShrink={1} minWidth={0} alignItems="flex-start">
        <Button label={pro ? first.label + " · Pro" : first.label} title={pro ? first.label + " · Pro" : first.label} variant="plain" flush compact stopPropagation onPress={() => open(first)}>
          <Box flexDirection="row" gap={1} alignItems="center">
            <Text fg={colors.text}>{label}</Text>
            {showTarget && <Text fg={colors.borderFocused}>{target}</Text>}
            {displayWidth(label) + 2 <= room && <Icon name="open" color={colors.borderFocused} />}
          </Box>
        </Button>
      </Box>
      {others.length > 0 && (nativePaneChrome ? (
        <MenuPopover label={t("More research")} placement="bottom-end" boundary="pane" open={menuOpen} onOpenChange={setOpen}
          trigger={trigger} items={items} onSelect={choose} />
      ) : trigger)}
    </Box>
  );
}
