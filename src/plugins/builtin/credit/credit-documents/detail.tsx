import { formatDay } from "../../../../utils/day-format";
import { useCallback, useMemo, useRef, type ReactNode, type RefObject } from "react";
import type { CreditFact, CreditHeadroom, CreditInstrument } from "../../../../api-client/credit-documents";
import { Button, ChartTableHeader, DataTableStackView, DetailScrollBody, ExternalLinkText, KeyValueRow, Notice, PaneStatusBody, QueryBar, Section, usePaneStatusFooter, type StatItem } from "../../../../components";
import { useAsyncResource, usePluginPaneState } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { useOpenFilingLink } from "../../shared/open-filing";
import { quoteBlockStyle } from "../../../../components/ui/quote";
import { fetchCreditInstrument } from "./client";
import { comparatorSymbol, covenantNumber, covenantReason, covenantTerms, creditPercent, factColumns, factValue, fieldLabel, hasAmendments, headroomTone, NO_VALUE, sentence, structuredFields } from "./model";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeCharsRange,
  fixedIncomeCovenantDetail,
  fixedIncomeCovenantReason,
  fixedIncomeDebtFiled,
  fixedIncomeError,
  fixedIncomeFactValueText,
  fixedIncomeHint,
  fixedIncomePeriodEnd,
  fixedIncomeQuoteMatch,
  fixedIncomeText,
  fixedIncomeTrackedSince,
  localizeFixedIncomeColumns,
} from "../fixed-income/display";

const LABEL_WIDTH = 16;
const MATCH = { exact: "Exact", whitespace: "Whitespace normalized", nfkc_whitespace: "Unicode and whitespace normalized" } as Record<string, string>;

/** The verbatim filing text, set apart from the metadata by a rule; never reflowed or restyled. */
function Quote({ text, width }: { text: string; width: number }) {
  const colors = useThemeColors(), desktop = useUiCapabilities().nativePaneChrome === true;
  return <Box paddingLeft={1} border={desktop ? undefined : ["left"]} borderColor={colors.borderFocused}
    style={desktop ? quoteBlockStyle() : undefined} data-gloom-role="credit-quote">
    <Text width={Math.max(1, width - 2)} wrapMode="word" wrapText fg={colors.textBright}>{text}</Text>
  </Box>;
}
function LabeledRow({ label, children }: { label: string; children: ReactNode }) {
  const colors = useThemeColors();
  return <Box height={1} flexDirection="row" overflow="hidden">
    <Box width={LABEL_WIDTH} flexShrink={0}><Text fg={colors.textDim}>{label}</Text></Box>
    {children}
  </Box>;
}
function CreditFactEvidence({ symbol, fact, width, scrollRef }: { symbol: string; fact: CreditFact; width: number; scrollRef: RefObject<ScrollBoxRenderable | null> }) {
  const colors = useThemeColors(), openFilingLink = useOpenFilingLink();
  const language = useAppLanguage();
  const inner = Math.max(1, width - 2);
  const terms = covenantTerms(fact), structured = terms ? null : structuredFields(fact);
  const rawRows = terms?.fields ?? structured ?? [{ label: "Value", value: factValue(fact) }];
  const rows = rawRows.map((row) => ({
    ...row,
    label: fixedIncomeText(row.label, language),
    value: fixedIncomeFactValueText(row.value, language),
    detail: fixedIncomeCovenantDetail(row.detail, language),
    muted: row.value === NO_VALUE || row.value === "Not computable",
  }));
  return <DetailScrollBody ref={scrollRef} resetScrollKey={fact.id}>
    {rows.map((row) => <KeyValueRow key={row.label} label={row.label} value={row.value} detail={row.detail} labelWidth={LABEL_WIDTH}
      tone={row.muted ? "muted" : undefined} />)}
    {terms?.reason ? <Box paddingLeft={LABEL_WIDTH} width={inner}><Notice tone="muted">{fixedIncomeCovenantReason(terms.reason, language)}</Notice></Box> : null}
    {terms?.definition ? <Section title={fixedIncomeText("Definition", language)}><Text width={inner} wrapMode="word" wrapText fg={colors.text}>{terms.definition}</Text></Section> : null}
    <Section title={fixedIncomeText("Filing text", language)}><Quote text={fact.quote} width={inner} /></Section>
    <Section title={fixedIncomeText("Source", language)}>
      <LabeledRow label={fixedIncomeText("Filing", language)}>
        <Text fg={colors.text} attributes={TextAttributes.BOLD}>{`${fact.form} · ${fixedIncomeDebtFiled(fact.filedAt, language)}`}</Text>
        <Text fg={colors.textDim}>{"  "}</Text>
        <ExternalLinkText url={fact.filingUrl} label={fixedIncomeText("Open filing", language)} color={colors.borderFocused} onOpen={(url) => openFilingLink(url, { symbol })} />
      </LabeledRow>
      <KeyValueRow label={fixedIncomeText("Period", language)} value={fact.asOf}
        detail={fact.periodEnd && fact.periodEnd !== fact.asOf ? fixedIncomePeriodEnd(fact.periodEnd, language) : undefined} labelWidth={LABEL_WIDTH} />
      {fact.effectiveDate && fact.effectiveDate !== fact.asOf && fact.effectiveDate !== fact.filedAt ? <KeyValueRow label={fixedIncomeText("Effective", language)} value={fact.effectiveDate} labelWidth={LABEL_WIDTH} tone={fact.status === "pending" ? "warning" : undefined} /> : null}
      <KeyValueRow label={fixedIncomeText("Revision", language)} value={fixedIncomeText(fieldLabel(fact.status), language)}
        detail={fixedIncomeText(fact.status === "pending" ? "Not yet in effect" : fact.supersedesId ? "Supersedes earlier disclosure" : "Original observation", language)}
        labelWidth={LABEL_WIDTH} tone={fact.status === "pending" ? "warning" : undefined} />
      <KeyValueRow label={fixedIncomeText("Confidence", language)} value={`${Math.round(fact.confidence * 100)}%`} labelWidth={LABEL_WIDTH} />
      <KeyValueRow label={fixedIncomeText("Text match", language)}
        value={fixedIncomeQuoteMatch(MATCH[fact.quoteMatchMode] ?? fieldLabel(fact.quoteMatchMode), language)}
        detail={fixedIncomeCharsRange(fact.quoteOffset, fact.quoteOffset + fact.quoteSourceLength, fact.language, language)} labelWidth={LABEL_WIDTH} />
    </Section>
  </DetailScrollBody>;
}
/** The covenant the detail was opened from: which test, where it stands, most important first so a short pane keeps the lead. */
function covenantFigures(covenant: CreditHeadroom, fact: CreditFact | undefined, language: ReturnType<typeof useAppLanguage>): StatItem[] {
  return [
    { id: "covenant", label: fixedIncomeText("Covenant", language), value: sentence(covenant.metric), wide: true },
    { id: "headroom", label: fixedIncomeText("Headroom", language), value: creditPercent(covenant.headroomPercent), tone: headroomTone(covenant) ?? (covenant.headroomPercent === null ? "muted" : undefined) },
    { id: "limit", label: fixedIncomeText("Limit", language), value: `${comparatorSymbol(covenant.comparator, covenant.inclusive)} ${covenantNumber(covenant.threshold, fact)}` },
    { id: "reported", label: fixedIncomeText("Reported", language), value: covenantNumber(covenant.current, fact), tone: covenant.current === null ? "muted" : undefined, detail: covenant.current === null ? undefined : covenant.asOf },
    { id: "status", label: fixedIncomeText("Status", language), value: fixedIncomeText(fieldLabel(covenant.status), language), tone: covenant.status === "breach" ? "negative" : "muted" },
  ];
}
export function CreditInstrumentDetail({ symbol, instrument, width, height, focused, accessKey, view, setView, covenant, captured, pro, onUpgrade, openId, setOpen }: {
  openId: string | null; setOpen: (id: string | null) => void;
  symbol: string; instrument: CreditInstrument; width: number; height: number; focused: boolean; accessKey: string;
  view: string; setView: (view: string) => void; covenant?: CreditHeadroom | null; captured?: CreditInstrument | null; pro: boolean; onUpgrade: () => void;
}) {
  // The company's filings open in its SEC pane; a document elsewhere in the browser.
  const colors = useThemeColors(), openFilingLink = useOpenFilingLink();
  const language = useAppLanguage();
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const loader = useCallback(() => captured ? Promise.resolve(captured) : fetchCreditInstrument(symbol, instrument.id), [symbol, instrument.id, accessKey, captured]);
  const resource = useAsyncResource(loader, { initialData: () => captured ?? instrument });
  const data = resource.data ?? instrument;
  const [selectedId, setSelected] = usePluginPaneState<string | null>(`credit:fact:selected:${instrument.id}:${view}`, null);
  const amended = hasAmendments(data);
  const rows = useMemo(() => view === "history" ? amended ? [...data.history!].sort((a, b) => b.filedAt.localeCompare(a.filedAt) || a.field.localeCompare(b.field)) : []
    : [...data.facts].sort((a, b) => a.field.localeCompare(b.field) || a.factKey.localeCompare(b.factKey)), [data, view, amended]);
  // Opened from a covenant, the cursor starts on that covenant's terms.
  const selected = rows.find((row) => row.id === selectedId) ?? rows.find((row) => row.id === covenant?.id) ?? rows[0] ?? null;
  const open = rows.find((row) => row.id === openId) ?? null;
  usePaneStatusFooter({ registrationId: "credit:instrument", loading: resource.loading, error: resource.error ? fixedIncomeError(resource.error, language) : null,
    hints: selected ? [{ id: "credit:open-source", key: "o", label: fixedIncomeHint("Open filing", "pen filing", language), onPress: () => openFilingLink((open ?? selected).filingUrl, { symbol }) }] : [] });
  const columns = useMemo(() => localizeFixedIncomeColumns(factColumns(view, width), language), [language, view, width]);
  const query = <QueryBar width={width} view={{ value: view, options: [
    { value: "terms", label: fixedIncomeText("Current terms", language) },
    { value: "history", label: fixedIncomeText("Amendment history", language) },
  ], onChange: (value) => { setView(value); setOpen(null); } }} />;
  // Why headroom is missing stays beside the figures it explains.
  const reason = covenant ? fixedIncomeCovenantReason(covenantReason(covenant, data.facts) ?? "", language) || null : null;
  const header = covenant ? <Box flexDirection="column">
    <ChartTableHeader width={width} height={height - (reason ? 2 : 0)} tableRows={rows.length} tableColumns={columns} query={query} figures={covenantFigures(covenant, data.facts.find((fact) => fact.id === covenant.id), language)} />
    {reason ? <Box paddingX={1} width={width}><Notice tone="muted">{reason}</Notice></Box> : null}
  </Box> : query;
  if (view === "history" && (!pro || !amended)) {
    const first = [...data.facts].sort((a, b) => a.filedAt.localeCompare(b.filedAt))[0];
    return <Box flexDirection="column" flexGrow={1} minHeight={0}>
      {header}
      <PaneStatusBody empty emptyTitle={fixedIncomeText(pro ? "No amendments recorded." : "Amendment history is part of Gloom Pro.", language)}
        emptyMessage={pro && first ? fixedIncomeTrackedSince(first.form, first.filedAt, language) : undefined}
        actions={pro ? undefined : <Button label="Upgrade to Pro" onPress={onUpgrade} />} />
    </Box>;
  }
  return <DataTableStackView<CreditFact> columns={columns} items={rows} sortColumnId={view === "history" ? "filed" : "field"} sortDirection={view === "history" ? "desc" : "asc"} focused={focused} rootWidth={width} rootHeight={height}
    rootBefore={header}
    getItemKey={(row) => row.id} selection={{ kind: "id", selectedId: selected?.id ?? null, getId: (row) => row.id, onChange: setSelected }}
    renderCell={(row, column) => {
      const raw = column.id === "field" ? fieldLabel(row.field)
        : column.id === "value" ? factValue(row)
          : column.id === "asOf" ? formatDay(row.asOf)
            : column.id === "filed" ? formatDay(row.filedAt)
              : fieldLabel(row.status);
      const text = column.id === "field" ? fixedIncomeText(raw, language)
        : column.id === "value" ? fixedIncomeFactValueText(raw, language)
          : column.id === "status" ? fixedIncomeText(raw, language)
            : raw;
      return {
        text,
        ...(text !== raw ? { value: raw, reportText: raw } : {}),
        color: row.status === "superseded" ? colors.textDim : row.status === "pending" && column.id === "status" ? colors.warning : column.id === "field" ? colors.textBright : colors.text,
        keepColorWhenSelected: row.status === "pending" && column.id === "status",
      };
    }}
    onActivate={(row) => setOpen(row.id)} detailOpen={!!open} onBack={() => setOpen(null)} detailTitle={open ? fixedIncomeText(fieldLabel(open.field), language) : undefined}
    detailScrollRef={detailScrollRef} detailContent={open ? <CreditFactEvidence symbol={symbol} scrollRef={detailScrollRef} fact={open} width={width} /> : null}
    emptyStateTitle={fixedIncomeText("No supported terms in this disclosure.", language)}
    selectedTextOverridesCellColor freezeFirstColumn showHorizontalScrollbar />;
}
