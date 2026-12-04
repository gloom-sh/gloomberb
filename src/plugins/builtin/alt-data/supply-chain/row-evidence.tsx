import { MISSING_VALUE } from "../../../../utils/format";
import { useRef } from "react";
import type { SupplyRow } from "../../../../api-client/supply-chain";
import { Badge, Button, DetailScrollBody, ExternalLink, KeyValueRow, Prose, Section, StatGrid, type StatItem } from "../../../../components";
import { useShortcut } from "../../../../react/input";
import { scrollByLines } from "../../../../state/pane-scroll-registry";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { isPlainKey } from "../../../../utils/keyboard";
import { counterpartyKind, disclosedValue, disclosureText, dollars, isTaggedFact, nativeValue, periodText, relationshipLabel, ROLE_COLORS, shareParts, sourceLabel, sourceValueLabel, sourceValueText } from "./model";
import { canShowQuote, corroborationLabel, evidenceDate, evidenceLabel, isUnconfirmed, tierLabel } from "./trust";
import { DisclosureQuote } from "./disclosure-quote";
import { supplyDisplayName } from "./graph-model";

function SourceGloss({ text, width }: { text: string; width: number }) {
  const colors = useThemeColors();
  return <Box flexDirection="column" marginBottom={1}>
    <Text fg={colors.textDim}>English gloss · machine translation</Text>
    <Prose text={text} width={Math.max(1, width - 3)} figures={false} />
  </Box>;
}

/** Verification and discovery dates follow the same rules in direct and multi-hop evidence. */
export function SupplyVerification({ row }: { row: SupplyRow }) {
  return <>
    {isUnconfirmed(row) ? <KeyValueRow label="Why unconfirmed" value={row.whyUnconfirmed ?? "Awaiting independent confirmation"} labelWidth={20} /> : null}
    <KeyValueRow label="Corroboration" value={corroborationLabel(row)} labelWidth={20} />
    {row.pctScope ? <KeyValueRow label="Percentage scope" value={row.pctScope} labelWidth={20} /> : null}
    {row.sectionRef ? <KeyValueRow label="Section" value={row.sectionRef} labelWidth={20} /> : null}
    {row.jurisdiction ? <KeyValueRow label="Jurisdiction" value={row.jurisdiction} country={row.jurisdiction} labelWidth={20} /> : null}
    {row.firstSeenAt ? <KeyValueRow label="First seen" value={row.firstSeenAt.slice(0, 10)} detail={row.lastSeenAt ? `last seen ${row.lastSeenAt.slice(0, 10)}` : undefined} labelWidth={20} /> : null}
    {!isUnconfirmed(row) && row.lastConfirmedAt ? <KeyValueRow label="Last confirmed" value={row.lastConfirmedAt.slice(0, 10)} labelWidth={20} /> : null}
  </>;
}

/**
 * Source history shares quoting rights and native values. `onOpenSource` opens a link: an SEC filing in the SEC pane, any
 * other page in the browser. Path draws it as its scoped keyboard action (`sourceButtons`), the table as links.
 */
export function SupplySources({ row, width, onOpenSource, sourceButtons = false }: { row: SupplyRow; width: number; onOpenSource: (url: string) => void; sourceButtons?: boolean }) {
  const sourceLink = (url: string, label: string, compactLabel = label) => sourceButtons
    ? <Box flexDirection="row"><Button variant="plain" compact flush label={compactLabel} onPress={() => onOpenSource(url)} /></Box>
    : <ExternalLink url={url} label={label} onOpen={onOpenSource} />;
  return <>
    {row.evidence?.length ? [...row.evidence].sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || a.tier - b.tier || b.publishedAt.localeCompare(a.publishedAt)).map((item) =>
      <Section key={item.id} title={item.title || item.publisher} width={Math.max(1, width - 2)}>
        <KeyValueRow label="Publisher" value={item.publisher} detail={item.publishedAt.slice(0, 10)} labelWidth={20} />
        <KeyValueRow label="Evidence" value={tierLabel(item.tier)} detail={item.status !== "active" ? item.status : item.textOrigin === "asr" ? "Speech transcript" : undefined} labelWidth={20} />
        {item.verificationStatus === "lead" ? <KeyValueRow label="Verification" value="Unconfirmed supporting item" labelWidth={20} /> : null}
        {sourceValueText(item, row.nativeCurrency) ? <KeyValueRow label={sourceValueLabel(item.valueKind)} value={sourceValueText(item, row.nativeCurrency)!} labelWidth={20} /> : null}
        {canShowQuote(item) && item.quote ? <DisclosureQuote role={row.role} quote={item.quote} quoteLanguage={item.quoteLanguage} width={width} /> : <KeyValueRow label="Quotation" value={item.textOrigin === "snippet" ? "Original text not verified" : "Link only"} labelWidth={20} />}
        {canShowQuote(item) && item.englishGloss ? <SourceGloss text={item.englishGloss} width={width} /> : null}
        {sourceLink(item.url, "Open source")}
      </Section>) : <>
      <KeyValueRow label="Disclosure" value={`${sourceLabel(row)} · filed ${row.filedDate ?? MISSING_VALUE}`} labelWidth={20} />
      {row.quoteMatchMode ? <KeyValueRow label="Evidence match" value={row.quoteMatchMode === "exact" ? "Exact text" : row.quoteMatchMode === "whitespace" ? "Whitespace normalized" : "Unicode and whitespace normalized"} labelWidth={20} /> : null}
      <DisclosureQuote role={row.role} quote={disclosureText(row)} quoteLanguage={row.quoteLanguage} width={width} label={isTaggedFact(row) ? "Tagged in the filing" : undefined} />
      {row.quoteGloss ? <SourceGloss text={row.quoteGloss} width={width} /> : null}
      {sourceLink(row.filingUrl, `Open ${row.form ?? "filing"}${row.filedDate ? ` filed ${row.filedDate}` : ""}`, `Open ${row.form ?? "source"} filing`)}
    </>}
    {row.sourceAttribution ? <Prose text={row.sourceAttribution} width={Math.max(1, width - 3)} figures={false} /> : null}
  </>;
}

export function RowEvidence({ row, focusId, width, height, focused, onOpenSource }: { row: SupplyRow; focusId?: string; width: number; height: number; focused: boolean; onOpenSource: (url: string) => void }) {
  const desktop = !!useUiCapabilities().nativePaneChrome;
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  useShortcut((event) => {
    if (!focused || !scrollRef.current || event.defaultPrevented) return;
    const delta = isPlainKey(event, "j", "down") ? 1 : isPlainKey(event, "k", "up") ? -1 : 0;
    if (!delta) return;
    event.preventDefault(); event.stopPropagation();
    scrollByLines(scrollRef.current, delta);
  });
  const share = shareParts(row, focusId);
  const native = nativeValue(row);
  const figures: StatItem[] = [
    ...(share ? [{ id: "share", label: "Share", value: share.value, detail: share.basis }] : []),
    ...(native || row.usd !== null ? [{ id: "value", label: "Value", value: disclosedValue(row) }] : []),
    { id: "period", label: "Period", value: periodText(row), detail: row.fiscalYear ? `Fiscal year ${row.fiscalYear}` : undefined },
    { id: "published", label: "Published", value: evidenceDate(row), detail: evidenceLabel(row) },
    { id: "confidence", label: "Confidence", value: `${Math.round(row.confidence * 100)}%` },
  ];
  const kind = counterpartyKind(row);
  return <Box width={width} height={desktop ? undefined : height} flexGrow={1} flexBasis={0} minHeight={0}>
    <DetailScrollBody ref={scrollRef} resetScrollKey={row.id}>
      <StatGrid items={figures} width={width} />
      {/* The desktop's detail body already holds the pane's inset. */}
      <Box flexDirection="column" paddingX={desktop ? 0 : 1} paddingTop={1}>
        <Box flexDirection="row" gap={1}><Badge tone={isUnconfirmed(row) ? "neutral" : "accent"} label={evidenceLabel(row)} />
          {row.leadStatus === "verified" ? <Badge tone="positive" label="Verified" /> : null}</Box>
        <KeyValueRow label="Reporting company" value={supplyDisplayName(row.reportingEntity.name)} labelWidth={20} />
        <KeyValueRow label="Relationship" value={`${relationshipLabel(row)} · ${row.direction === "in" ? "inbound" : row.direction === "out" ? "outbound" : "mutual"}`} color={ROLE_COLORS[row.role]} labelWidth={20} />
        {kind !== "company" ? <KeyValueRow label="Counterparty type" value={kind === "group" ? row.entityScope === "group" ? "Named corporate group" : "Aggregate concentration group" : "Undisclosed by the filer"} labelWidth={20} /> : null}
        {row.entityScope === "group" && !row.counterparty.aggregate ? <KeyValueRow label="Metric scope" value="Corporate group" labelWidth={20} /> : null}
        {native && row.usd !== null ? <KeyValueRow label="USD amount" value={dollars(row)} labelWidth={20} /> : null}
        <SupplyVerification row={row} />
        <SupplySources row={row} width={width} onOpenSource={onOpenSource} />
      </Box>
    </DetailScrollBody>
  </Box>;
}
