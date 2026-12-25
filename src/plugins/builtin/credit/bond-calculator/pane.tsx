import { dayCell, formatDay } from "../../../../components/ui/day-cell";
import { MISSING_VALUE, signedFixed } from "../../../../utils/format";
import { useCallback, useMemo, useRef, useState } from "react";
import { Box, ScrollBox } from "../../../../ui";
import { DataTableView, FieldGrid, KeyValueRow, Notice, QueryBar, Section, usePaneNoticeFooter, usePaneTabs, type GridField, type SelectControl } from "../../../../components";
import { usePaneSettingValue, usePaneStateValue, useShortcut } from "../../../../public/react";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { usePaneResource } from "../../shared/pane-resource";
import { loadBondBenchmark } from "./client";
import { bondDraftFromOptions, calculateBond, type BondDraft } from "./model";
import { errorMessage } from "../../../../utils/errors";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeBondError,
  fixedIncomeError,
  fixedIncomeHint,
  fixedIncomeNotice,
  fixedIncomeTemplate,
  fixedIncomeText,
  localizeFixedIncomeColumns,
} from "../fixed-income/display";

const TABS = [{ label: "Valuation", value: "valuation" }, { label: "Cash flows", value: "cashflows" }, { label: "Sensitivity", value: "sensitivity" }];
const MODES = [{ label: "Yield", value: "yield" }, { label: "Price", value: "price" }];
const FREQUENCIES = [{ label: "Annual", value: "1" }, { label: "Semiannual", value: "2" }, { label: "Quarterly", value: "4" }];
const CONVENTIONS = [{ label: "ACT/ACT ICMA", value: "act-act-icma" }, { label: "30/360 US", value: "30-360-us" }];
const FIELDS = ["settlement", "maturity", "coupon", "quote"] as const;
const FLOW_COLUMNS = [
  { id: "date", label: "Payment date", width: 14, align: "left" as const },
  { id: "amount", label: "Cash / 100", width: 13, align: "right" as const },
  { id: "presentValue", label: "PV / 100", width: 13, align: "right" as const },
];
const SHOCK_COLUMNS = [
  { id: "shiftBps", label: "Shift bp", width: 10, align: "right" as const },
  { id: "yieldPercent", label: "Yield %", width: 11, align: "right" as const },
  { id: "cleanPrice", label: "Clean / 100", width: 14, align: "right" as const },
  { id: "priceChange", label: "Change / 100", width: 14, align: "right" as const },
  { id: "returnPercent", label: "Return %", width: 12, align: "right" as const },
];
const loadBenchmark = () => loadBondBenchmark();
const fixed = (value: number | null | undefined, digits = 4) => value == null ? MISSING_VALUE : value.toFixed(digits);

export function BondCalculatorPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const [settlement] = usePaneSettingValue<string | undefined>("settlement", undefined);
  const [maturity] = usePaneSettingValue<string | undefined>("maturity", undefined);
  const [coupon] = usePaneSettingValue<string | undefined>("coupon", undefined);
  const [yieldInput] = usePaneSettingValue<string | undefined>("yield", undefined);
  const [price] = usePaneSettingValue<string | undefined>("price", undefined);
  const [frequency] = usePaneSettingValue<string | undefined>("frequency", undefined);
  const [dayCount] = usePaneSettingValue<string | undefined>("dayCount", undefined);
  const [endOfMonth] = usePaneSettingValue<boolean | undefined>("endOfMonth", undefined);
  const [tab, setTab] = usePaneSettingValue("tab", "valuation");
  const seed = useMemo(() => bondDraftFromOptions({ settlement, maturity, coupon, yield: yieldInput, price, frequency, dayCount, endOfMonth }),
    [settlement, maturity, coupon, yieldInput, price, frequency, dayCount, endOfMonth]);
  const [draft, setDraft] = usePaneStateValue<BondDraft>("draft", seed);
  const [activeField, setActiveField] = useState<(typeof FIELDS)[number] | null>(null);
  const [flowRow, setFlowRow] = useState(0);
  const frequencyControl = useRef<SelectControl>(null);
  const conventionControl = useRef<SelectControl>(null);
  const { data, loading, error } = usePaneResource(loadBenchmark, { focused });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const update = useCallback((patch: Partial<BondDraft>) => {
    // Controlled native fields can echo an update during the same commit.
    // Preserve an atomic mode/quote change instead of replaying an older draft.
    if (Object.entries(patch).every(([key, value]) => draftRef.current[key as keyof BondDraft] === value)) return;
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
  }, [setDraft]);
  const evaluation = useMemo(() => {
    try { return { result: calculateBond(draft, data?.points), error: null }; }
    catch (failure) { return { result: null, error: errorMessage(failure) }; }
  }, [draft, data]);
  const displayEvaluationError = evaluation.error ? fixedIncomeBondError(evaluation.error, language) : null;
  const result = evaluation.result;
  const setMode = useCallback((mode: string) => {
    if (mode !== "yield" && mode !== "price") return;
    update({ mode, quote: result ? String(Number((mode === "yield" ? result.analytics.yieldPercent : result.analytics.cleanPrice).toPrecision(13))) : draft.quote });
  }, [result, draft.quote, update]);
  const selectTab = useCallback((value: string) => { setActiveField(null); setTab(value); }, [setTab]);
  const tabs = useMemo(() => TABS.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) })), [language]);
  const modes = useMemo(() => MODES.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) })), [language]);
  const frequencies = useMemo(() => FREQUENCIES.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) })), [language]);
  const conventions = useMemo(() => CONVENTIONS.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) })), [language]);
  const flowColumns = useMemo(() => localizeFixedIncomeColumns(FLOW_COLUMNS, language), [language]);
  const shockColumns = useMemo(() => localizeFixedIncomeColumns(SHOCK_COLUMNS, language), [language]);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs, activeValue: tab, onSelect: selectTab, focused: focused && !activeField, dense: true });
  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped || event.ctrl || event.alt || event.meta || event.super) return;
    const consume = () => { event.preventDefault(); event.stopPropagation(); };
    // The grid walks its fields with Tab and leaves them on Esc.
    // Shifted letters are global chords (Shift+R refreshes everything).
    if (event.targetEditable || event.shift) return;
    if (event.name === "e") { consume(); setTab("valuation"); setActiveField("settlement"); }
    else if ((event.name === "j" || event.name === "k") && tab === "valuation") {
      consume();
      const index = activeField ? FIELDS.indexOf(activeField) : -1;
      setActiveField(FIELDS[(index + (event.name === "j" ? 1 : -1) + FIELDS.length) % FIELDS.length]!);
    }
    // The bar's conventions are one key each rather than stops in the Tab order,
    // where they would take focus without showing it.
    else if (tab === "valuation" && event.name === "m") { consume(); setMode(draft.mode === "yield" ? "price" : "yield"); }
    else if (tab === "valuation" && event.name === "f") { consume(); frequencyControl.current?.open(); }
    else if (tab === "valuation" && event.name === "d") { consume(); conventionControl.current?.open(); }
    else if (tab === "valuation" && event.name === "n") { consume(); update({ endOfMonth: !draft.endOfMonth }); }
  }, { enabled: focused, allowEditable: true, phase: "before", scope: "bond-calculator:form" });
  const notices = [
    ...(data?.notices ?? []).map((notice) => fixedIncomeNotice(notice, language)),
    ...(result && !result.spread && !loading && !error
      ? [fixedIncomeNotice("Treasury spread needs matching dated tenors bracketing remaining maturity. Older servers may lack observation dates.", language)]
      : []),
  ];
  usePaneNoticeFooter({ registrationId: "bond-calculator:notices", notices, focused: focused && !activeField });
  // The tables' headers say "/ 100", so the settlement date is the context left to state.
  const settlementInfo = useMemo(() => tab !== "valuation" && result
    ? [{ id: "settlement", parts: [{ text: fixedIncomeTemplate("settlement {date}", { date: result.terms.settlement }, language), tone: "muted" as const }] }] : undefined,
  [language, result, tab]);
  usePaneStatusFooter({ registrationId: "bond-calculator", loading,
    error: error ? (language === "zh-CN" ? `国债收益率：${fixedIncomeError(error, language)}` : `Treasury: ${error}`) : null,
    info: settlementInfo,
    hints: [
      { id: "edit", key: "e", label: fixedIncomeHint("Edit", "dit", language), onPress: () => { setTab("valuation"); setActiveField("settlement"); } },
      ...(tab === "valuation" && !activeField ? [
        { id: "mode", key: "m", label: fixedIncomeHint("Mode", "ode", language), onPress: () => setMode(draft.mode === "yield" ? "price" : "yield") },
        { id: "frequency", key: "f", label: fixedIncomeHint("Frequency", "requency", language), onPress: () => frequencyControl.current?.open() },
        { id: "day-count", key: "d", label: fixedIncomeHint("Day count", "ay count", language), onPress: () => conventionControl.current?.open() },
        { id: "eom", key: "n", label: fixedIncomeHint("End-of-month", " month end", language), onPress: () => update({ endOfMonth: !draft.endOfMonth }) },
      ] : []),
    ] });

  const availableWidth = Math.max(12, width - 3);
  const paired = width >= 70;
  const metricWidth = paired ? Math.floor(availableWidth / 2) : availableWidth;
  const dateField = (id: "settlement" | "maturity", label: string): GridField => ({ id, label, kind: "text", valueText: draft[id], placeholder: "YYYY-MM-DD",
    onText: (value) => update({ [id]: value }) });
  const numberField = (id: "coupon" | "quote", label: string): GridField => ({ id, label, value: Number(draft[id]) || 0, valueText: draft[id],
    allowNegative: id === "quote", onValue: (value) => update({ [id]: String(value) }), onClear: () => update({ [id]: "" }) });
  const gridFields = [dateField("settlement", fixedIncomeText("Settlement", language)), dateField("maturity", fixedIncomeText("Maturity", language)),
    numberField("coupon", fixedIncomeText("Coupon %", language)),
    numberField("quote", fixedIncomeText(draft.mode === "yield" ? "Yield %" : "Clean price", language))];
  const metricRows = result ? [
    [{ label: fixedIncomeText("Clean price", language), value: fixed(result.analytics.cleanPrice) }, { label: fixedIncomeText("Yield", language), value: `${fixed(result.analytics.yieldPercent)}%` }],
    [{ label: fixedIncomeText("Dirty price", language), value: fixed(result.analytics.dirtyPrice) }, { label: fixedIncomeText("Accrued", language), value: fixed(result.analytics.accruedInterest) }],
    [{ label: fixedIncomeText("Macaulay", language), value: `${fixed(result.analytics.macaulayDuration)} ${fixedIncomeText("yr", language)}` }, { label: fixedIncomeText("Modified", language), value: `${fixed(result.analytics.modifiedDuration)} ${fixedIncomeText("yr", language)}` }],
    [{ label: fixedIncomeText("Convexity", language), value: `${fixed(result.analytics.convexity)} ${fixedIncomeText("yr²", language)}` }, { label: fixedIncomeText("DV01", language), value: `${fixed(result.analytics.dv01, 6)} ${fixedIncomeText("per 100 face", language)}` }],
  ] : [];
  return <Box flexDirection="column" width={width} height={height}>
    {tabStrip}
    {tab === "valuation" ? <>
      <QueryBar width={width} filters={[
        { id: "mode", label: fixedIncomeText("Mode", language), inline: true, value: draft.mode, options: modes, onChange: setMode },
        { id: "frequency", label: fixedIncomeText("Frequency", language), value: draft.frequency, options: frequencies, onChange: (value: string) => update({ frequency: value }), controlRef: frequencyControl },
        { id: "dayCount", label: fixedIncomeText("Day count", language), value: draft.dayCount, options: conventions, onChange: (value: string) => update({ dayCount: value }), controlRef: conventionControl },
        { id: "endOfMonth", kind: "toggle", label: fixedIncomeText("End-of-month", language), value: draft.endOfMonth, onChange: (value) => update({ endOfMonth: value }) },
      ]} />
      <FieldGrid fields={gridFields} activeId={activeField} width={width} focused={focused}
        // Four inputs sit on one row or two, never three and an orphan.
        columns={width >= 100 ? 4 : width >= 42 ? 2 : 1}
        onActivate={(id) => setActiveField(id as (typeof FIELDS)[number])} onDeactivate={() => setActiveField(null)} />
      <ScrollBox flexGrow={1} flexBasis={0} minHeight={0} scrollY focusable={false}>
        {displayEvaluationError ? <Notice tone="negative">{displayEvaluationError}</Notice> : result ? <Box paddingX={1} flexDirection="column">
          <Section title={fixedIncomeText("Per 100 face", language)}>
            {metricRows.map((row, index) => <Box key={index} flexDirection={paired ? "row" : "column"}>{row.map((metric) => <KeyValueRow key={metric.label} {...metric} width={metricWidth} color={index === 0 ? colors.textBright : undefined} />)}</Box>)}
          </Section>
          <Section title={result.spread
            ? fixedIncomeTemplate("Treasury · as of {date}", { date: formatDay(result.spread.asOf) }, language)
            : language === "zh-CN" ? fixedIncomeText("Treasury benchmark", language) : "Treasury"}>
            <KeyValueRow label={fixedIncomeText("Spread", language)} value={result.spread ? `${signedFixed(result.spread.spreadBps, 1)} bp` : fixedIncomeText("Unavailable", language)} width={availableWidth} color={result.spread ? colors.borderFocused : colors.textMuted} />
            {result.spread ? <KeyValueRow label={fixedIncomeText("Par yield", language)} value={`${fixed(result.spread.benchmarkPercent)}%`} width={availableWidth} /> : null}
          </Section>
        </Box> : null}
      </ScrollBox>
    </> : displayEvaluationError ? <Notice tone="negative">{displayEvaluationError}</Notice> : result ? <>
      {tab === "cashflows" ? <DataTableView emptyStateTitle={fixedIncomeText("No future cash flows", language)} columns={flowColumns} items={result.analytics.cashFlows} getItemKey={(row) => row.date}
        // A read-only cursor, so j/k and the page keys reach every payment.
        selection={{ kind: "index", selectedIndex: flowRow, onChange: setFlowRow }} focused={focused} rootHeight={Math.max(1, height - tabRows)} sortColumnId={null} sortDirection="asc"
        renderCell={(row, column) => column.id === "date" ? dayCell(row.date) : ({ text: fixed(row[column.id as "amount" | "presentValue"]) })} />
        : <DataTableView emptyStateTitle={fixedIncomeText("No yield scenarios", language)} columns={shockColumns} items={result.sensitivity} getItemKey={(row) => String(row.shiftBps)} selection={{ kind: "none" }} focused={focused} rootHeight={Math.max(1, height - tabRows)} sortColumnId={null} sortDirection="asc"
          renderCell={(row, column) => { const value = row[column.id as keyof typeof row]; return { text: column.id === "shiftBps" ? `${value! > 0 ? "+" : ""}${value}` : fixed(value), color: column.id === "priceChange" && value != null ? value > 0 ? colors.positive : value < 0 ? colors.negative : colors.text : undefined }; }} />}
    </> : null}
  </Box>;
}
