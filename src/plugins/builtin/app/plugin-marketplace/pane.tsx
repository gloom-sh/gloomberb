import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import {
  Button,
  confirmDialog,
  DetailScrollBody,
  DataTableStackView,
  EmptyState,
  KeyValueRow,
  openUrl,
  PaneStatusBody,
  QueryBar,
  RemoteImage,
  Section,
  SectionHeading,
  useExternalLinkFooter,
  useQueryBarSearch,
  type DataTableCell,
  type DataTableColumn,
  type DataTableKeyEvent,
  type PaneHint,
} from "../../../../components";
import { choiceDialog } from "../../../../components/ui";
import { loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { useRowNotes } from "../../../../components/ui/row-notes";
import { colors } from "../../../../theme/colors";
import { useAppLanguage } from "../../../../i18n/react";
import type { PaneProps } from "../../../../types/plugin";
import { Box, ScrollBox, Text, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { useDialog } from "../../../../ui/dialog";
import { isPlainKeyboardEvent } from "../../../../utils/keyboard";
import { displayWidth } from "../../../../utils/format";
import { requiredGloomberb } from "../../../../utils/semver";
import { logFailure } from "../../../../utils/log-failure";
import { VERSION } from "../../../../version";
import { getCurrentPluginTarget, runsExternalPlugins } from "../../../current-target";
import { pluginSetupCommandId } from "../../../registry/setup-command";
import { useAppSelector } from "../../../../state/app/context";
import { BUILTIN_EDITORIAL } from "../../../builtin-editorial";
import { usePluginAppActions, usePluginPaneState } from "../../../runtime";
import { DEBUG_LOG_TEMPLATE_ID } from "../debug/template";
import { loadRegistry, registryPluginUrl } from "../../../marketplace/feed";
import { highlightedCodes, pluginFunctions, proFunctionCount, type PluginFunction } from "../../../plugin-functions";
import {
  matchingPack,
  packChange,
  packToggles,
  restoreToggles,
  STARTER_PACKS,
  type PackChange,
  type StarterPack,
} from "../../../marketplace/packs";
import {
  buildRows,
  collectCategories,
  CORE_PLUGIN_ID,
  filterEntries,
  hasUpdate,
  installConsent,
  isInstallable,
  isManaged,
  mergeCatalog,
  needsRemoteCheck,
  registryPin,
  sortEntries,
  statusOf,
  versionLabel,
  type MarketplaceEntry,
  type MarketplaceRow,
  type MarketplaceStatus,
  type MarketplaceStatusKind,
  type RegistryPlugin,
} from "../../../marketplace/model";
import { activateInstall, activateInstalledPlugin } from "../../../marketplace/activation";
import { getMarketplaceHost, getPluginManager, type MarketplaceHost } from "../../../marketplace/store";

import { PLUGIN_MARKETPLACE_PANE_ID } from "../../../marketplace/ids";
import { displayCell, ownLabel } from "../../../../i18n/scoped-display";
import {
  displayInstallConsent,
  displayPackName,
  displayPackTagline,
  displayPluginFailure,
  displayPluginSection,
  displayPluginStatus,
  localizePluginColumns,
  packTemplate,
  packText,
  pluginsHint,
  pluginsTemplate,
  pluginsText,
  type PluginActionFailure,
} from "./display";
import { t } from "../../../../i18n";

type Column = DataTableColumn & { id: "name" | "tagline" | "panes" | "functions" | "pro" | "status" };

const ALL_CATEGORIES = "all";
/** Category ids are lowercase words; these read wrong title-cased. */
const CATEGORY_LABELS: Record<string, string> = { ai: "AI" };

function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? category.charAt(0).toUpperCase() + category.slice(1);
}

/**
 * A row reads as a name, a short line and three chips: how many panes, the codes that open them, and
 * how many of its functions Pro unlocks. A narrow pane leaves PRO, then FUNCTIONS, past its edge
 * (COLUMN_DROP_ORDER), which says so and scrolls to them on Shift+Right.
 */
const COLUMN_DROP_ORDER = ["pro", "functions"] as const;

function buildColumns(width: number, fit: { functions: number; status: number }): Column[] {
  const nameWidth = Math.min(23, Math.max(14, Math.floor(width * 0.2)));
  // The description takes what the other columns leave; the chips take what they need.
  return [
    { id: "name", label: "PLUGIN", width: nameWidth, align: "left" },
    { id: "tagline", label: "DESCRIPTION", width: 16, align: "left", flexGrow: 1 },
    { id: "panes", label: "PANES", width: 5, align: "right" },
    { id: "functions", label: "FUNCTIONS", width: fit.functions, align: "left" },
    { id: "pro", label: "PRO", width: 3, align: "right" },
    { id: "status", label: "STATUS", width: fit.status, align: "left" },
  ];
}

/** What a row's chips say about a plugin. */
interface EntryFacts {
  panes: number;
  paneNames: string[];
  functions: PluginFunction[];
  /** At most three codes, for the row. */
  codes: string[];
  /** Functions Free cannot fully open. */
  pro: number;
}

/** Read from what the plugin registered when it is loaded here, so a built-in reads the way this build has it. */
function entryFacts(entry: MarketplaceEntry, host: MarketplaceHost | null): EntryFacts {
  const live = entry.installed && host && !entry.loadError ? host.contributions(entry.id) : null;
  const functions = live
    ? pluginFunctions({ templates: live.templates, commands: live.commands })
    : (entry.contributes?.shortcuts ?? []).map((shortcut) => ({
      code: shortcut.code,
      name: shortcut.name,
      description: shortcut.description,
      ...(shortcut.access ? { access: shortcut.access } : {}),
    }));
  return {
    panes: live ? live.panes.length : entry.contributes?.panes.length ?? 0,
    paneNames: live ? live.panes.map((pane) => pane.name) : [],
    functions,
    codes: entry.bundled ? highlightedCodes(entry.id, functions) : functions.slice(0, 3).map((fn) => fn.code),
    pro: proFunctionCount(functions),
  };
}

const ACCESS_LABELS = { pro: "Pro", preview: "Pro, free preview" } as const;

const STATUS_COLORS: Record<MarketplaceStatusKind, string> = {
  failed: colors.negative,
  duplicate: colors.warning,
  "needs-restart": colors.warning,
  // Nothing to act on here: the section says it, the word only where else it runs.
  unsupported: colors.textMuted,
  "needs-setup": colors.warning,
  update: colors.textBright,
  "needs-gloomberb": colors.warning,
  errors: colors.warning,
  // On is the normal state, so it stays quiet and what is off stands out.
  enabled: colors.textDim,
  disabled: colors.textBright,
  none: colors.textDim,
};

function rowKey(row: MarketplaceRow): string {
  return row.type === "header" ? `header:${row.section}` : row.entry.id;
}

const isEntryRow = (row: MarketplaceRow) => row.type === "entry";

function renderCell(
  row: MarketplaceRow,
  column: Column,
  rowState: { selected: boolean },
  rowStatus: (entry: MarketplaceEntry) => MarketplaceStatus,
  failureFor: (entry: MarketplaceEntry) => PluginActionFailure | null,
  facts: (entry: MarketplaceEntry) => EntryFacts,
  language: ReturnType<typeof useAppLanguage>,
): DataTableCell {
  if (row.type === "header") return { text: "" };
  const { entry } = row;
  const selected = rowState.selected ? colors.selectedText : undefined;

  switch (column.id) {
    case "panes": {
      const panes = facts(entry).panes;
      return { text: panes > 0 ? String(panes) : "", color: selected ?? colors.textDim };
    }
    case "functions":
      return { text: facts(entry).codes.join(" "), color: selected ?? colors.text };
    case "pro": {
      const pro = facts(entry).pro;
      return { text: pro > 0 ? String(pro) : "", color: selected ?? colors.textBright };
    }
    case "name":
      return {
        text: entry.name,
        color: selected ?? (entry.featured ? colors.textBright : colors.text),
        ...(entry.featured ? { attributes: TextAttributes.BOLD } : {}),
      };
    case "tagline": {
      const failure = failureFor(entry);
      return failure
        ? { ...displayCell(failure.reason, displayPluginFailure(failure, language).reason), color: selected ?? STATUS_COLORS[failure.kind ?? "failed"] }
        : { text: entry.tagline, color: selected ?? colors.textDim };
    }
    case "status": {
      const status = rowStatus(entry);
      return { ...displayCell(status.text, displayPluginStatus(status, language)), color: selected ?? STATUS_COLORS[status.kind] };
    }
  }
}

function describeContributions(
  entry: MarketplaceEntry,
  host: MarketplaceHost | null,
  language: ReturnType<typeof useAppLanguage>,
): string[] {
  const parts: string[] = [];
  const live = entry.installed && host ? host.contributions(entry.id) : null;
  const panes = live ? live.panes.length : entry.contributes?.panes.length ?? 0;
  const capabilities = live ? live.capabilities : entry.contributes?.capabilities.length ?? 0;
  const commands = live ? live.commands.length : 0;
  if (panes > 0) parts.push(pluginsTemplate(panes === 1 ? "{count} pane" : "{count} panes", { count: panes }, language));
  if (capabilities > 0) parts.push(pluginsTemplate(capabilities === 1 ? "{count} data source" : "{count} data sources", { count: capabilities }, language));
  if (commands > 0) parts.push(pluginsTemplate(commands === 1 ? "{count} command" : "{count} commands", { count: commands }, language));
  if (live ? live.broker : entry.contributes?.broker) parts.push(pluginsText("a broker integration", language));
  return parts;
}

function EntryDetail({ entry, width, host, status, failure, language }: {
  entry: MarketplaceEntry;
  width: number;
  host: MarketplaceHost | null;
  /** The row's STATUS. */
  status: MarketplaceStatus;
  /** What the last action on this plugin ran into, said in full. */
  failure: PluginActionFailure | null;
  language: ReturnType<typeof useAppLanguage>;
}) {
  const contributes = describeContributions(entry, host, language);
  const live = entry.installed && host ? host.contributions(entry.id) : null;
  const opensWith = live
    ? live.templates.map((template) => template.prefix ?? template.label).filter(Boolean)
    : [];
  const rowWidth = Math.max(1, width - 2);

  return (
    <ScrollBox flexDirection="column" width={width} flexGrow={1} flexBasis={0} minHeight={0} paddingLeft={1} paddingRight={1} scrollY focusable={false}>
      <Box flexDirection="row" gap={2} height={1}>
        <Text fg={colors.textDim}>{entry.tier}</Text>
        {entry.categories.length > 0 ? <Text fg={colors.textDim}>{entry.categories.join(", ")}</Text> : null}
        {versionLabel(entry) ? <Text fg={hasUpdate(entry) ? colors.textBright : colors.textDim}>{versionLabel(entry)}</Text> : null}
        {status.text ? <Text fg={STATUS_COLORS[status.kind]}>{displayPluginStatus(status, language)}</Text> : null}
      </Box>

      {entry.description ? (
        <Box paddingTop={1} flexDirection="column">
          <Text fg={colors.text}>{entry.description}</Text>
        </Box>
      ) : null}

      {failure ? (
        <Box paddingTop={1} flexDirection="column">
          <Text fg={STATUS_COLORS[failure.kind ?? "failed"]} wrapText>{displayPluginFailure(failure, language).text}</Text>
        </Box>
      ) : null}

      <Box paddingTop={1} flexDirection="column">
        {contributes.length > 0 ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Adds", language)} value={contributes.join(", ")} /> : null}
        {opensWith.length > 0 ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Opens with", language)} value={opensWith.join(", ")} /> : null}
        {/*
          * Declared by the plugin author and not enforced: plugins are not
          * sandboxed, so this is a hint about intent, not a limit. Labelled
          * "Declares" rather than "Network" so it does not read as a guarantee.
          */}
        {entry.hosts.length > 0 ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Declares", language)} value={entry.hosts.join(", ")} /> : null}
        {entry.repo ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Source", language)} value={`github.com/${entry.repo}`} /> : null}
        {entry.minGloomberb ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Requires", language)} value={requiredGloomberb(entry.minGloomberb) ? pluginsTemplate("Gloom {required}, this is {version}", { required: entry.minGloomberb, version: VERSION }, language) : `Gloom ${entry.minGloomberb}`} /> : null}
        {entry.linked ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Linked", language)} value={entry.directory ?? pluginsText("local checkout", language)} /> : null}
        {entry.installedCommit ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Commit", language)} value={entry.installedCommit.slice(0, 7)} /> : null}
        {!entry.installed && entry.availableCommit ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Pinned", language)} value={`${entry.availableVersion ?? ""} ${entry.availableCommit.slice(0, 7)}`.trim()} /> : null}
        {entry.needsSetup ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Setup", language)} value={pluginsText("Missing a required setting. Press s.", language)} /> : null}
        {entry.loadError ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText(entry.duplicateOf ? "Skipped" : "Error", language)} value={entry.loadError} /> : null}
        {entry.lastError && !entry.loadError ? <KeyValueRow labelWidth={11} width={rowWidth} emphasis={false} label={pluginsText("Last error", language)} value={entry.lastError} /> : null}
      </Box>

      {!entry.installed && !entry.bundled && entry.repo ? (
        runsExternalPlugins() ? (
          <Box paddingTop={1} flexDirection="column">
            <Text fg={colors.textDim}>{pluginsText("Runs with your full permissions. Read the source first.", language)}</Text>
            <Text fg={colors.textBright}>{`gloom install ${entry.repo}`}</Text>
          </Box>
        ) : (
          // No shell here, so the install command would be a dead end. Say
          // where plugins run instead: the web app is the storefront.
          <Box paddingTop={1} flexDirection="column">
            <Text fg={colors.textDim}>{pluginsText("Plugins run in the desktop app and the terminal.", language)}</Text>
            <Text fg={colors.textBright}>gloom.sh</Text>
          </Box>
        )
      ) : null}
    </ScrollBox>
  );
}

/** gloom.sh keeps a reviewed capture of these functions. */
function functionShotUrl(code: string): string {
  return `https://gloom.sh/screenshots/fn/${encodeURIComponent(code)}.png`;
}

/** A built-in: what it adds and what Pro opens, function by function. */
function BuiltinDetail({ entry, width, facts, scrollRef, language }: {
  entry: MarketplaceEntry;
  width: number;
  facts: EntryFacts;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  language: ReturnType<typeof useAppLanguage>;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  // DetailScrollBody pads a cell on each side, and its scrollbar takes one.
  const rowWidth = Math.max(1, width - 4);
  const nameWidth = Math.max(12, Math.min(34, rowWidth - 8 - 20));
  const status = statusOf(entry);
  const shots = nativePaneChrome ? (BUILTIN_EDITORIAL[entry.id]?.screenshots ?? []).slice(0, 2) : [];
  const shotWidth = Math.min(rowWidth, 72);
  const summary = [
    pluginsTemplate(facts.panes === 1 ? "{count} pane" : "{count} panes", { count: facts.panes }, language),
    pluginsTemplate(facts.functions.length === 1 ? "{count} function" : "{count} functions", { count: facts.functions.length }, language),
    ...(facts.pro > 0 ? [`${facts.pro} Pro`] : []),
  ];

  return (
    <DetailScrollBody ref={scrollRef} resetScrollKey={entry.id}>
      <Box flexDirection="row" gap={2} height={1}>
        <Text fg={STATUS_COLORS[status.kind]}>{displayPluginStatus(status, language)}</Text>
        <Text fg={colors.textDim}>{summary.join(" · ")}</Text>
      </Box>

      {entry.description ? (
        <Box paddingTop={1} flexDirection="column">
          <Text fg={colors.text}>{entry.description}</Text>
        </Box>
      ) : null}

      {shots.length > 0 ? (
        <Box paddingTop={1} flexDirection="column" gap={1}>
          {shots.map((code) => (
            <RemoteImage
              key={code}
              src={functionShotUrl(code)}
              alt={pluginsTemplate("{code} in Gloom", { code }, language)}
              label={code}
              width={shotWidth}
              height={Math.max(8, Math.floor(shotWidth * 0.3))}
            />
          ))}
        </Box>
      ) : null}

      {facts.functions.length > 0 ? (
        <Section title={pluginsText("Functions", language)} width={rowWidth}>
          {facts.functions.map((fn) => (
            // The code is what people type, so it leads; Pro reads in the PRO column's colour.
            <Box key={fn.code} flexDirection="row" height={1} width={rowWidth} overflow="hidden">
              <Box width={8} flexShrink={0}><Text fg={colors.textBright}>{fn.code}</Text></Box>
              <Box width={nameWidth} flexShrink={0} overflow="hidden"><Text fg={colors.text}>{fn.name}</Text></Box>
              {fn.access ? <Box flexShrink={1} minWidth={0} overflow="hidden"><Text fg={colors.warning}>{pluginsText(ACCESS_LABELS[fn.access], language)}</Text></Box> : null}
            </Box>
          ))}
        </Section>
      ) : null}

      {facts.paneNames.length > 0 ? (
        <Box paddingTop={1} flexDirection="column">
          <SectionHeading title={pluginsText("Panes", language)} width={rowWidth} />
          <Text fg={colors.textDim}>{facts.paneNames.join(", ")}</Text>
        </Box>
      ) : null}
    </DetailScrollBody>
  );
}

/**
 * What the research heading says the plugins on are: the pack they match, or
 * a custom set once someone switched one by hand.
 */
function packStateLabel(
  pack: StarterPack | null,
  language: ReturnType<typeof useAppLanguage>,
): string {
  return pack
    ? packTemplate("{name} pack", { name: displayPackName(pack, language) }, language)
    : packText("Custom set", language);
}

/** What choosing a pack would switch from here, for its row in the chooser. */
function packChangeSummary(change: PackChange, language: ReturnType<typeof useAppLanguage>): string {
  if (change.turnOff.length === 0 && change.turnOn.length === 0) return packText("current", language);
  return [
    ...(change.turnOn.length > 0 ? [packTemplate("{count} on", { count: change.turnOn.length }, language)] : []),
    ...(change.turnOff.length > 0 ? [packTemplate("{count} off", { count: change.turnOff.length }, language)] : []),
  ].join(", ");
}

/** One line per kind of change, with the plugins it names; as wide as the dialog it sits in. */
function PackChangeBody({
  change,
  name,
  language,
}: {
  change: PackChange;
  name: (id: string) => string;
  language: ReturnType<typeof useAppLanguage>;
}) {
  const lines = [
    { label: packText("Turn off", language), ids: change.turnOff },
    { label: packText("Turn on", language), ids: change.turnOn },
    { label: packText("Keep", language), ids: change.keep },
  ].filter((line) => line.ids.length > 0).map((line) => ({ ...line, heading: `${line.label} ${line.ids.length}` }));
  // Wide enough for the longest heading in any language, plus a gap.
  const headingWidth = Math.max(12, ...lines.map((line) => displayWidth(line.heading) + 2));
  return (
    <Box flexDirection="column" width="100%" gap={1}>
      {lines.map((line) => (
        <Box key={line.label} flexDirection="row" width="100%">
          <Box width={headingWidth} flexShrink={0}>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{line.heading}</Text>
          </Box>
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Text fg={colors.text} wrapText>{line.ids.map(name).join(", ")}</Text>
          </Box>
        </Box>
      ))}
      {change.turnOff.length > 0 ? (
        <Text fg={colors.textDim} wrapText>{packText("Panes are hidden, not closed. Undo brings them back.", language)}</Text>
      ) : null}
    </Box>
  );
}

type Busy = { id: string; verb: "installing" | "updating" | "removing" } | null;

/**
 * What the last action on one plugin ran into, said on its row: `status` in
 * STATUS, `reason` in place of its description, `text` in its detail. It
 * stands while the row's own status is what it was when the failure first
 * showed, and goes when that moves: a toggle, a restart, a later install.
 */
function statusKey(entry: MarketplaceEntry): string {
  const status = statusOf(entry);
  return `${status.kind}:${status.text}`;
}
const entryId = (entry: MarketplaceEntry) => entry.id;

export function PluginMarketplacePane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const dialog = useDialog();
  const { createPaneFromTemplate, showPane, openPluginCommandWorkflow, notify } = usePluginAppActions();
  const [query, setQuery] = useState("");
  const [category, setCategory] = usePluginPaneState<string | null>("category", null);
  // Built-ins are what Gloomberb is made of, so they show unless filtered out.
  const [showBuiltin, setShowBuiltin] = usePluginPaneState<boolean>("showBuiltin", true);
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedId", null);
  const [detailOpen, setDetailOpen] = usePluginPaneState<boolean>("detailOpen", false);
  const { active: searchFocused, focus: focusSearch, blur: blurSearch, searchProps } = useQueryBarSearch();
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);

  const [registry, setRegistry] = useState<RegistryPlugin[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [stale, setStale] = useState(false);
  // Bumped after any local change so the list is re-read from the host.
  const [localRevision, setLocalRevision] = useState(0);
  const [busy, setBusy] = useState<Busy>(null);
  // Remote heads for plugins the registry does not pin, so a private or
  // side-loaded install can report an update like every other row.
  const [remoteHeads, setRemoteHeads] = useState<Record<string, string>>({});
  const [checkingRemotes, setCheckingRemotes] = useState(false);
  const [remoteCheckError, setRemoteCheckError] = useState<string | null>(null);
  const [remoteRevision, setRemoteRevision] = useState(0);

  const refresh = useCallback((force: boolean) => {
    if (force) setRemoteRevision((value) => value + 1);
    setStatus((current) => (current === "ready" ? current : "loading"));
    void loadRegistry({ force }).then((result) => {
      setRegistry(result.plugins);
      setStale(result.stale);
      setStatus(result.error && result.plugins.length === 0 ? "error" : "ready");
    });
  }, []);

  useEffect(() => refresh(false), [refresh]);

  const host = getMarketplaceHost();
  const manager = getPluginManager();
  const target = getCurrentPluginTarget();
  // A switch from anywhere (a pack, a toast, a sync) re-reads the list.
  const disabledPlugins = useAppSelector((state) => state.config.disabledPlugins);
  const entries = useMemo(() => {
    void localRevision;
    void disabledPlugins;
    const installed = host?.listInstalled() ?? [];
    return sortEntries(mergeCatalog({ registry, installed, target, remoteHeads }));
  }, [host, registry, target, localRevision, remoteHeads, disabledPlugins]);
  const currentPack = useMemo(() => matchingPack(disabledPlugins), [disabledPlugins]);
  // Rebuilt with the entries, which a switch or an install already refreshes.
  const factsFor = useMemo(() => {
    const cache = new Map<string, EntryFacts>();
    return (entry: MarketplaceEntry): EntryFacts => {
      const cached = cache.get(entry.id);
      if (cached) return cached;
      const facts = entryFacts(entry, host);
      cache.set(entry.id, facts);
      return facts;
    };
  }, [entries, host]);
  // By plugin id, until the next action on the plugin. A failure takes the
  // row's status as the list shows it after the action, and goes once that
  // status moves on.
  const { noteFor: failureFor, setNote: setFailure } = useRowNotes<MarketplaceEntry, PluginActionFailure>(entries, { key: entryId, signature: statusKey });
  // What an action on one plugin is doing, or ran into, is said on its row.
  const rowStatus = useCallback((entry: MarketplaceEntry): MarketplaceStatus => {
    if (busy?.id === entry.id) return { kind: "none", text: busy.verb };
    const failure = failureFor(entry);
    return failure ? { kind: failure.kind ?? "failed", text: failure.status } : statusOf(entry);
  }, [busy, failureFor]);
  const renderRow = useCallback((
    row: MarketplaceRow,
    column: Column,
    _index: number,
    rowState: { selected: boolean },
  ) => renderCell(row, column, rowState, rowStatus, failureFor, factsFor, language), [factsFor, failureFor, language, rowStatus]);

  // Keyed by the folders themselves: the entries array is rebuilt whenever an
  // answer lands, and re-running the check on its own result would never stop.
  const unlistedDirectories = useMemo(
    () => entries.filter(needsRemoteCheck).map((entry) => entry.directory!).sort(),
    [entries],
  );
  const unlistedKey = unlistedDirectories.join(",");

  useEffect(() => {
    const directories = unlistedKey ? unlistedKey.split(",") : [];
    const eligible = new Set(directories);
    // Forget removed or newly pinned/linked installs, including the last one.
    setRemoteHeads((previous) => {
      const retained = Object.entries(previous).filter(([directory]) => eligible.has(directory));
      return retained.length === Object.keys(previous).length ? previous : Object.fromEntries(retained);
    });
    setRemoteCheckError(null);
    const check = manager?.remoteHeads;
    if (!check || directories.length === 0) {
      setCheckingRemotes(false);
      return;
    }
    let cancelled = false;
    setCheckingRemotes(true);
    void (async () => {
      try {
        const heads = await check(directories);
        if (cancelled) return;
        // An omitted folder is unanswered, not proof that it is up to date.
        const answers = directories.filter((directory) => !!heads[directory]);
        setRemoteHeads((previous) => ({
          ...previous,
          ...Object.fromEntries(answers.map((directory) => [directory, heads[directory]!])),
        }));
        setRemoteCheckError(answers.length < directories.length ? "Update check incomplete" : null);
      } catch (error) {
        if (cancelled) return;
        logFailure("plugin-marketplace.pane", "Check installed plugin remote heads failed")(error);
        setRemoteCheckError("Plugin update check failed");
      } finally {
        if (!cancelled) setCheckingRemotes(false);
      }
    })();
    return () => { cancelled = true; };
  }, [manager, unlistedKey, localRevision, remoteRevision]);

  const visible = useMemo(
    () => filterEntries(entries, { query, category, showBuiltin }),
    [entries, query, category, showBuiltin],
  );
  const categories = useMemo(
    () => collectCategories(filterEntries(entries, { query: "", category: null, showBuiltin })),
    [entries, showBuiltin],
  );
  const rows = useMemo(() => buildRows(visible), [visible]);

  const selected = useMemo(
    () => visible.find((entry) => entry.id === selectedId) ?? visible[0] ?? null,
    [visible, selectedId],
  );

  const bump = useCallback(() => setLocalRevision((value) => value + 1), []);

  // The terminal's default dialog is 60 columns, 54 inside its border and
  // padding; a wider body runs over the border.
  const confirmWidth = Math.min(54, Math.max(44, width - 8));

  const announceAdded = useCallback((pluginId: string, name: string, verb: string, activeHost: MarketplaceHost) => {
    const added = activeHost.contributions(pluginId);
    const parts: string[] = [];
    if (added.panes.length > 0) parts.push(pluginsTemplate(added.panes.length === 1 ? "{count} pane" : "{count} panes", { count: added.panes.length }, language));
    if (added.commands.length > 0) parts.push(pluginsTemplate(added.commands.length === 1 ? "{count} command" : "{count} commands", { count: added.commands.length }, language));
    if (added.capabilities > 0) parts.push(pluginsTemplate(added.capabilities === 1 ? "{count} data source" : "{count} data sources", { count: added.capabilities }, language));
    if (added.broker) parts.push(pluginsText("a broker", language));
    const firstTemplate = added.templates[0];
    const firstPane = added.panes[0];
    const shownVerb = pluginsText(verb, language);
    notify({
      body: parts.length > 0
        ? pluginsTemplate("{verb} {name}: {parts}.", { verb: shownVerb, name, parts: parts.join(", ") }, language)
        : pluginsTemplate("{verb} {name}.", { verb: shownVerb, name }, language),
      type: "success",
      ...(firstTemplate || firstPane
        ? {
          action: {
            label: "Open",
            onClick: () => {
              if (firstTemplate) createPaneFromTemplate(firstTemplate.id);
              else if (firstPane) showPane(firstPane.id);
            },
          },
        }
        : {}),
    });
  }, [createPaneFromTemplate, language, notify, showPane]);

  /**
   * The registry's code for this plugin needs a newer Gloomberb. Installing or
   * updating would land it anyway and it would then fail to compile, so say
   * what to do instead, on the row: its STATUS already says `needs …` unless
   * something outranks it there (`failed`, `needs restart`). Also leaves a
   * working older checkout alone, and does not update one that already needs
   * a newer Gloomberb: updates only move forward, so that would not help either.
   */
  const refuseTooNew = useCallback((entry: MarketplaceEntry): boolean => {
    const required = requiredGloomberb(entry.minGloomberb) ?? entry.needsGloomberb;
    if (!required) return false;
    if (statusOf(entry).kind !== "needs-gloomberb") {
      setFailure(entry.id, {
        kind: "needs-gloomberb",
        status: `needs ${required}`,
        reason: `Needs Gloom ${required}. Update Gloom first.`,
        text: `${entry.name} needs Gloom ${required}. Update Gloom first.`,
        message: { code: "needs-gloom", name: entry.name, required },
      });
    }
    return true;
  }, [setFailure]);

  const installSelected = useCallback(async () => {
    if (!selected || !isInstallable(selected) || !manager || !host || busy) return;
    // Installs address the repository, not the plugin id: there is no central
    // name resolution, so owner/repo is the only unambiguous reference.
    const repo = selected.repo;
    if (!repo) return;
    if (refuseTooNew(selected)) return;
    const pin = registryPin(selected);
    const consent = displayInstallConsent(installConsent({ ...selected, repo }, pin), selected.name, language);
    const confirmed = await confirmDialog(dialog, {
      title: consent.title,
      body: consent.body,
      confirmLabel: pluginsText("Install", language),
      confirmVariant: "primary",
      width: confirmWidth,
    });
    if (!confirmed) return;

    const entry = selected;
    setBusy({ id: entry.id, verb: "installing" });
    setFailure(entry.id, null);
    const result = await manager.install(repo, pin);
    if (!result.ok) {
      setBusy(null);
      setFailure(entry.id, {
        status: "install failed",
        reason: result.error,
        text: `Could not install ${entry.name}: ${result.error}`,
        message: { code: "install-failed", name: entry.name, error: result.error },
      });
      return;
    }
    const activated = await activateInstall(result, host, manager);
    setBusy(null);
    bump();
    if (activated.ok && activated.restart) notify({
      body: pluginsTemplate("Restart to finish installing {name}.", { name: entry.name }, language),
      type: "info",
    });
    else if (activated.ok) announceAdded(activated.pluginId, activated.name, "Installed", host);
    else setFailure(entry.id, {
      status: "load failed",
      reason: activated.error,
      text: `${entry.name} installed but did not load: ${activated.error}`,
      message: { code: "installed-not-loaded", name: entry.name, error: activated.error },
    });
  }, [announceAdded, bump, busy, confirmWidth, dialog, host, language, manager, notify, refuseTooNew, selected, setFailure]);

  const updateSelected = useCallback(async () => {
    if (!selected || !isManaged(selected) || !manager || !host || busy || selected.linked) return;
    if (refuseTooNew(selected)) return;
    const directory = selected.directory!;
    const entry = selected;
    const reinstall = !!entry.loadError;
    setBusy({ id: entry.id, verb: "updating" });
    setFailure(entry.id, null);
    const result = await manager.update(directory, registryPin(entry));
    if (!result.ok) {
      setBusy(null);
      setFailure(entry.id, {
        status: "update failed",
        reason: result.error,
        text: `Could not update ${entry.name}: ${result.error}`,
        message: { code: "update-failed", name: entry.name, error: result.error },
      });
      return;
    }
    if (result.kept) {
      setBusy(null);
      notify({
        body: pluginsTemplate("Kept {name}: {reason}.", { name: entry.name, reason: result.kept }, language),
        type: "info",
      });
      return;
    }
    const activated = await activateInstalledPlugin(directory, host, manager);
    setBusy(null);
    bump();
    if (activated.ok && activated.restart) {
      notify({
        body: pluginsTemplate(reinstall ? "Restart to finish reloading {name}." : "Restart to finish updating {name}.", { name: entry.name }, language),
        type: "info",
      });
    } else if (activated.ok) {
      announceAdded(activated.pluginId, activated.name, reinstall ? "Reloaded" : "Updated", host);
    } else {
      setFailure(entry.id, {
        status: "load failed",
        reason: activated.error,
        text: `${entry.name} updated but did not load: ${activated.error}`,
        message: { code: "updated-not-loaded", name: entry.name, error: activated.error },
      });
    }
  }, [announceAdded, bump, busy, host, language, manager, notify, refuseTooNew, selected, setFailure]);

  /**
   * A removal that failed is said on the plugin's row while the list still
   * has one. A stopped plugin can leave the list, files and all; then only a
   * toast is left to say it.
   */
  const failRemoval = useCallback((entry: MarketplaceEntry, failure: PluginActionFailure) => {
    const installed = host?.listInstalled() ?? [];
    const listed = mergeCatalog({ registry, installed, target, remoteHeads }).some((candidate) => candidate.id === entry.id);
    if (listed) setFailure(entry.id, failure);
    else notify({ body: displayPluginFailure(failure, language).text, type: "error" });
  }, [host, language, notify, registry, remoteHeads, setFailure, target]);

  const removeSelected = useCallback(async () => {
    if (!selected || !isManaged(selected) || !manager || !host || busy) return;
    const entry = selected;
    const confirmed = await confirmDialog(dialog, {
      title: pluginsTemplate("Remove {name}?", { name: entry.name }, language),
      body: entry.linked
        ? [pluginsText("Removes the link. Your local checkout is left alone.", language)]
        : [
            entry.path
              ? pluginsTemplate("Deletes {path}.", { path: entry.path }, language)
              : pluginsTemplate("Deletes the {directory} plugin folder.", { directory: entry.directory ?? entry.id }, language),
            pluginsText("Its panes close now. Settings it saved are kept.", language),
          ],
      confirmLabel: pluginsText("Remove", language),
      width: confirmWidth,
    });
    if (!confirmed) return;
    setBusy({ id: entry.id, verb: "removing" });
    setFailure(entry.id, null);
    let removalStarted = false;
    try {
      // Stop the native side first: a successful view stop drops its catalog
      // entry, so it must remain available if the native stop fails.
      await manager.deactivate?.(entry.id);
      await host.deactivate(entry.id, entry.directory);
      removalStarted = true;
      const result = await manager.remove(entry.directory!);
      if (result.ok) notify({
        body: pluginsTemplate("Removed {name}.", { name: entry.name }, language),
        type: "success",
      });
      else failRemoval(entry, {
        status: "remove failed",
        reason: result.error,
        text: `Could not remove ${entry.name}: ${result.error}`,
        message: { code: "remove-failed", name: entry.name, error: result.error },
      });
    } catch (error) {
      logFailure("plugin-marketplace.pane", "Remove plugin failed")(error);
      failRemoval(entry, removalStarted
        ? {
            status: "remove failed",
            reason: "Removal failed. Restart and try again.",
            text: `Could not remove ${entry.name}. Removal failed. Restart and try again.`,
            message: { code: "remove-failed-after-removal", name: entry.name },
          }
        : {
            status: "stop failed",
            reason: "Could not be stopped. Files kept. Restart before removing it.",
            text: `Could not remove ${entry.name}. Plugin could not be stopped. Files kept. Restart before removing it.`,
            message: { code: "remove-failed-after-stop", name: entry.name },
          });
    } finally {
      setBusy(null);
      bump();
    }
  }, [bump, busy, confirmWidth, dialog, failRemoval, host, language, manager, notify, selected]);

  const toggleSelected = useCallback(async () => {
    if (!host || !selected || !selected.installed || !selected.toggleable || selected.loadError) return;
    const entry = selected;
    if (entry.id === CORE_PLUGIN_ID && entry.bundled && entry.enabled) {
      const confirmed = await confirmDialog(dialog, {
        title: pluginsTemplate("Turn off {name}?", { name: entry.name }, language),
        body: [pluginsText("DES, G and the research pane stop working until you turn it back on.", language)],
        confirmLabel: pluginsText("Turn off", language),
        width: confirmWidth,
      });
      if (!confirmed) return;
    }
    host.setPluginEnabled(entry.id, !entry.enabled);
    bump();
  }, [bump, confirmWidth, dialog, host, language, selected]);

  const pluginName = useCallback(
    (id: string) => entries.find((entry) => entry.id === id)?.name ?? id,
    [entries],
  );

  /**
   * Says exactly what the pack turns off and on, applies it in one switch,
   * and offers Undo: nothing is closed, so the old set comes back as it was.
   */
  const applyPack = useCallback(async (pack: StarterPack) => {
    if (!host) return;
    const previous = [...disabledPlugins];
    const change = packChange(previous, pack);
    const toggles = packToggles(change);
    if (Object.keys(toggles).length === 0) {
      notify({
        body: packTemplate("{name} is already what you have on.", { name: displayPackName(pack, language) }, language),
        type: "info",
      });
      return;
    }
    const confirmed = await confirmDialog(dialog, {
      title: packTemplate("Apply {name}?", { name: displayPackName(pack, language) }, language),
      body: <PackChangeBody change={change} name={pluginName} language={language} />,
      confirmLabel: pluginsText("Apply", language),
      confirmVariant: "primary",
      width: confirmWidth,
    });
    if (!confirmed) return;
    host.setPluginsEnabled(toggles);
    bump();
    const parts = [
      ...(change.turnOff.length > 0 ? [packTemplate("{count} off", { count: change.turnOff.length }, language)] : []),
      ...(change.turnOn.length > 0 ? [packTemplate("{count} back on", { count: change.turnOn.length }, language)] : []),
    ];
    notify({
      body: packTemplate("{name} applied: {changes}.", {
        name: displayPackName(pack, language),
        changes: parts.join(", "),
      }, language),
      type: "success",
      // Long enough to reach for Undo after looking at the list.
      duration: 12_000,
      action: {
        label: packText("Undo", language),
        onClick: () => {
          host.setPluginsEnabled(restoreToggles(previous));
          bump();
        },
      },
    });
  }, [bump, confirmWidth, dialog, disabledPlugins, host, language, notify, pluginName]);

  /**
   * The packs as templates to apply: each with its tagline and what it would
   * switch from the plugins on now. Picking one goes to the confirmation that
   * names those plugins.
   */
  const choosePack = useCallback(async () => {
    if (!host) return;
    const id = await choiceDialog(dialog, {
      title: pluginsText("Apply a starter pack", language),
      selectedChoiceId: currentPack?.id,
      choices: STARTER_PACKS.map((pack) => ({
        id: pack.id,
        label: displayPackName(pack, language),
        description: displayPackTagline(pack, language),
        detail: packChangeSummary(packChange(disabledPlugins, pack), language),
      })),
      logSource: "plugin-marketplace.pane",
      logMessage: "Choose starter pack failed",
    });
    const pack = STARTER_PACKS.find((candidate) => candidate.id === id);
    if (pack) await applyPack(pack);
  }, [applyPack, currentPack, dialog, disabledPlugins, host, language]);

  // The pack reaches exactly the research section, so its heading says which
  // one the plugins on match and applies another.
  const renderSectionHeader = useCallback((row: MarketplaceRow) => {
    if (row.type !== "header") return null;
    const text = `${displayPluginSection(row.section, language)} (${row.count})`;
    if (row.section !== "research" || !host) return { text };
    return {
      text,
      action: {
        label: packStateLabel(currentPack, language),
        title: packText("Apply a starter pack", language),
        onPress: () => { void choosePack(); },
      },
    };
  }, [choosePack, currentPack, host, language]);

  const setupSelected = useCallback(() => {
    if (!selected || !selected.installed || !selected.hasSetup || !selected.enabled) return;
    openPluginCommandWorkflow(pluginSetupCommandId(selected.id));
  }, [openPluginCommandWorkflow, selected]);

  const openSelected = useCallback(() => {
    if (!host || !selected || !selected.installed || !selected.enabled || selected.loadError) return;
    const added = host.contributions(selected.id);
    const template = added.templates[0];
    const pane = added.panes[0];
    if (template) createPaneFromTemplate(template.id);
    else if (pane) showPane(pane.id);
  }, [createPaneFromTemplate, host, selected, showPane]);

  const openLog = useCallback(() => {
    if (!selected || !selected.installed) return;
    createPaneFromTemplate(DEBUG_LOG_TEMPLATE_ID, { values: { source: selected.id } });
  }, [createPaneFromTemplate, selected]);

  const canOpen = !!selected && !!host && selected.installed && selected.enabled && !selected.loadError
    && (host.contributions(selected.id).templates.length > 0 || host.contributions(selected.id).panes.length > 0);
  const tooNew = !!selected && (!!requiredGloomberb(selected.minGloomberb) || !!selected.needsGloomberb);
  const canInstall = !!selected && isInstallable(selected) && !!manager && !busy && !tooNew;
  const canUpdate = !!selected && isManaged(selected) && !selected.linked && !selected.duplicateOf && !!manager && !busy && !tooNew
    && (hasUpdate(selected) || !!selected.loadError);
  const canRemove = !!selected && isManaged(selected) && !!manager && !busy;
  const canToggle = !!selected && selected.installed && selected.toggleable && !selected.loadError;
  const canSetup = !!selected && selected.installed && selected.enabled && selected.hasSetup;
  const canLog = !!selected && selected.installed && !selected.duplicateOf && (selected.errorCount > 0 || !!selected.loadError);

  const handleKey = useCallback((key: string): boolean => {
    switch (key) {
      case "i": void installSelected(); return true;
      // Not u: that installs an app update whenever one is waiting.
      case "g": void updateSelected(); return true;
      case "x": void removeSelected(); return true;
      case "e": void toggleSelected(); return true;
      case "a": void choosePack(); return true;
      case "s": setupSelected(); return true;
      case "p": openSelected(); return true;
      case "d": openLog(); return true;
      case "r": refresh(true); return true;
      case "b": setShowBuiltin((value) => !value); return true;
      default: return false;
    }
  }, [choosePack, installSelected, openLog, openSelected, refresh, removeSelected, setShowBuiltin, setupSelected, toggleSelected, updateSelected]);

  /**
   * Pane keys go through the table's key handler, which runs while the pane
   * is focused whether the list is full or empty, and through the detail
   * view's when that is open. A global `useShortcut` on top would see the
   * same press a second time and undo every toggle.
   */
  const handleRootKeyDown = useCallback((event: DataTableKeyEvent) => {
    if (searchFocused || !isPlainKeyboardEvent(event)) return;
    return handleKey((event.name ?? "").toLowerCase()) ? true : undefined;
  }, [handleKey, searchFocused]);

  // The search bar lives above the list, so `/` in a detail goes back to it.
  const handleDetailKeyDown = useCallback((event: DataTableKeyEvent) => {
    if (searchFocused || !isPlainKeyboardEvent(event)) return;
    if (event.name === "/") {
      setDetailOpen(false);
      focusSearch();
      return true;
    }
    return handleKey((event.name ?? "").toLowerCase()) ? true : undefined;
  }, [focusSearch, handleKey, searchFocused, setDetailOpen]);
  useEffect(() => {
    if (detailOpen && searchFocused) blurSearch();
  }, [blurSearch, detailOpen, searchFocused]);

  const info = loadingErrorFooterInfo(
    status === "loading",
    status === "error" ? pluginsText("catalog unavailable", language) : null,
    () => t("The plugin catalog could not be loaded."),
  );
  if (stale) info.push({ id: "stale", notice: t("The plugin catalog is a saved copy and may be out of date."), parts: [{ text: pluginsText("stale catalog", language), tone: "warning" }] });
  if (checkingRemotes) info.push({ id: "remote-check", progress: true, parts: [{ text: pluginsText("checking unlisted plugins", language), tone: "muted" }] });
  if (remoteCheckError) info.push({
    id: "remote-error",
    notice: remoteCheckError === "Update check incomplete" ? t("Some unlisted plugins could not be checked for updates.") : t("Unlisted plugins could not be checked for updates."),
    parts: [{ text: pluginsText(remoteCheckError, language), tone: "warning" }],
  });
  const restartCount = entries.filter((entry) => entry.needsRestart).length;
  if (restartCount > 0 && !busy) {
    // What the install or update just pressed still needs.
    info.push({ id: "restart", inWords: "answer", parts: [{ text: pluginsText("restart to finish loading", language), tone: "warning" }] });
  }

  const hints: PaneHint[] = [];
  if (canInstall) hints.push({ id: "install", key: "i", label: pluginsHint("Install", "nstall", language), onPress: () => { void installSelected(); } });
  if (canUpdate) {
    hints.push(selected?.loadError
      ? { id: "update", key: "g", label: pluginsHint("Reload", " reload", language), title: pluginsText("Reload", language), onPress: () => { void updateSelected(); } }
      : { id: "update", key: "g", label: pluginsHint("Update", "et update", language), onPress: () => { void updateSelected(); } });
  }
  if (canToggle) hints.push({
    id: "toggle",
    key: "e",
    label: pluginsHint(selected?.enabled ? "Disable" : "Enable", selected?.enabled ? "disable" : "nable", language),
    title: pluginsText(selected?.enabled ? "Disable" : "Enable", language),
    onPress: () => { void toggleSelected(); },
  });
  if (canSetup) hints.push({ id: "setup", key: "s", label: pluginsHint("Setup", "etup", language), onPress: setupSelected });
  if (canOpen) hints.push({ id: "open-pane", key: "p", label: pluginsHint("Open Pane", "ane", language), onPress: openSelected });
  if (canLog) hints.push({ id: "log", key: "d", label: pluginsHint("Debug log", "ebug log", language), onPress: openLog });
  if (canRemove) hints.push({ id: "remove", key: "x", label: pluginsHint("Remove", " remove", language), onPress: () => { void removeSelected(); } });
  // A starter pack is the list's, not one plugin's: its detail does not offer it.
  if (host && !detailOpen) hints.push({ id: "packs", key: "a", label: pluginsHint("Apply a starter pack", "pply pack", language), title: pluginsText("Apply a starter pack", language), onPress: () => { void choosePack(); } });
  // A built-in has no repository; its page on gloom.sh shows it at work.
  const seeItUrl = selected?.bundled ? registryPluginUrl(selected.id) : null;
  if (seeItUrl) hints.push({ id: "see-it", key: "o", label: pluginsHint("See it on gloom.sh", " see it", language), title: pluginsText("See it on gloom.sh", language), onPress: () => openUrl(seeItUrl) });

  useExternalLinkFooter({
    registrationId: PLUGIN_MARKETPLACE_PANE_ID,
    focused,
    url: selected && !selected.bundled && selected.repo ? registryPluginUrl(selected.id) : null,
    source: selected && !selected.bundled && selected.repo ? "gloom.sh" : null,
    info,
    hints,
  });

  const fit = useMemo(() => ({
    functions: Math.min(16, Math.max(9, ...visible.map((entry) => factsFor(entry).codes.join(" ").length))),
    status: Math.min(14, Math.max(7, ...visible.map((entry) => displayWidth(displayPluginStatus(rowStatus(entry), language))))),
  }), [factsFor, language, rowStatus, visible]);
  const columns = useMemo(() => localizePluginColumns(buildColumns(width, fit), language), [fit, language, width]);
  // The pick is saved with the pane, so keep it listed (and resettable) even
  // when the catalog no longer has plugins in it.
  const categoryOptions = useMemo(
    () => [
      { label: pluginsText("All", language), value: ALL_CATEGORIES },
      ...(category && !categories.includes(category) ? [...categories, category] : categories)
        .map((entry) => ({ label: categoryLabel(entry), value: entry })),
    ],
    [categories, category, language],
  );
  // `b` stays the keyboard way to flip the built-in filter; the bar shows it.
  const emptyState = status === "error" ? (
    <EmptyState
      title={pluginsText("Plugin catalog unavailable.", language)}
      status="error"
      retry={{ onRetry: () => refresh(true) }}
    />
  ) : query || category ? (
    <EmptyState title={pluginsText("No plugins match.", language)} />
  ) : (
    <EmptyState
      title={pluginsText("Nothing installed yet.", language)}
      actions={showBuiltin ? undefined : (
        <Button label="Show built in" displayLabel={ownLabel("Show built in", pluginsText("Show built in", language))} variant="secondary" compact onPress={() => setShowBuiltin(true)} />
      )}
    />
  );

  if (status === "loading" && entries.length === 0) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        <PaneStatusBody loading align="center" />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      <DataTableStackView<MarketplaceRow, Column>
        focused={focused && !searchFocused}
        detailOpen={detailOpen && !!selected}
        detailScrollRef={selected?.bundled ? detailScrollRef : undefined}
        onBack={() => setDetailOpen(false)}
        detailContent={selected
          ? selected.bundled
            ? <BuiltinDetail entry={selected} width={width} facts={factsFor(selected)} scrollRef={detailScrollRef} language={language} />
            : <EntryDetail entry={selected} width={width} host={host} status={rowStatus(selected)} failure={failureFor(selected)} language={language} />
          : null}
        detailTitle={selected?.name}
        rootBefore={(
          <QueryBar
            width={width}
            search={{
              value: query,
              onChange: setQuery,
              placeholder: pluginsText("name", language),
              focused: focused && !detailOpen,
              ...searchProps,
            }}
            filters={[
              ...(categories.length > 1 || category ? [{
                id: "category",
                label: pluginsText("Category", language),
                value: category ?? ALL_CATEGORIES,
                defaultValue: ALL_CATEGORIES,
                options: categoryOptions,
                onChange: (value: string) => setCategory(value === ALL_CATEGORIES ? null : value),
              }] : []),
              { kind: "toggle" as const, id: "builtin", label: pluginsText("Built in", language), value: showBuiltin, defaultValue: true, onChange: setShowBuiltin },
            ]}
          />
        )}
        selection={{
          kind: "id",
          selectedId: selected?.id ?? null,
          getId: rowKey,
          onChange: (_id, row) => {
            if (row.type === "entry") setSelectedId(row.entry.id);
          },
        }}
        isNavigable={isEntryRow}
        onRootKeyDown={handleRootKeyDown}
        onDetailKeyDown={handleDetailKeyDown}
        onActivate={(row) => {
          if (row.type === "entry") setDetailOpen(true);
        }}
        rootWidth={width}
        rootHeight={height}
        columns={columns}
        columnDropOrder={COLUMN_DROP_ORDER}
        items={rows}
        getItemKey={rowKey}
        sortColumnId={null}
        sortDirection="asc"
        renderSectionHeader={renderSectionHeader}
        renderCell={renderRow}
        emptyContent={<Box width="100%" paddingX={1} paddingY={1}>{emptyState}</Box>}
        emptyStateTitle={pluginsText(status === "error" ? "Plugin catalog unavailable." : query || category ? "No plugins match." : "Nothing installed yet.", language)}
      />
    </Box>
  );
}
