import { ticketText } from "./display";
import { FigureText } from "../../../../components/ui/figure";
import type { ReactNode } from "react";
import { KeyValueRow, Notice, RatioBar, SectionHeading } from "../../../../components";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import type { TicketViewModel } from "./ticket";
import { strategyLegLabel } from "./strategy";
import { orderEstimatePrice } from "./orders-data";
import { heldCurrencyUnit } from "../../../../utils/currency-units";
import { formatMarketCostWithCurrency } from "../../../../market-data/market/format";

export const ticketNumber = (value: number | undefined) => value === undefined || !Number.isFinite(value) ? "Unavailable" : value.toLocaleString("en-US", { maximumFractionDigits: 4 });
export const ticketMoney = (value: number | undefined, currency = "USD") => {
  if (value === undefined || !Number.isFinite(value)) return "Not reported";
  if (heldCurrencyUnit(currency).divisor !== 1) return formatMarketCostWithCurrency(value, currency);
  return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(value);
};
/** Currency a broker preview's money figures are stated in (defaults to the contract's major unit when omitted). */
export const ticketPreviewCurrency = (preview: TicketViewModel["preview"] | undefined, contractCurrency = "USD") => {
  const stated = preview?.currency?.trim();
  return stated || heldCurrencyUnit(contractCurrency).currency || contractCurrency;
};
/** Order total across edit estimate, review confirmation, and receipt, without double-dividing preview amounts. */
export function ticketOrderTotal(
  model: Pick<TicketViewModel, "draft" | "quote" | "preview" | "phase">,
  contractCurrency = "USD",
): { amount: number | undefined; currency: string; formatted: string } {
  const previewCurrency = ticketPreviewCurrency(model.preview, contractCurrency);
  if (model.phase === "review" || model.phase === "submitting" || model.phase === "result") {
    const previewCost = model.preview?.estimatedCost === undefined ? undefined : Math.abs(model.preview.estimatedCost);
    return {
      amount: previewCost,
      currency: previewCurrency,
      formatted: ticketImpactMoney(model.preview, previewCost, previewCurrency),
    };
  }
  const unitInfo = heldCurrencyUnit(contractCurrency);
  const majorCurrency = unitInfo.currency || contractCurrency;
  const px = model.draft ? orderEstimatePrice(model.draft, model.quote) : undefined;
  const amount = model.draft && px !== undefined
    ? (px * model.draft.quantity * Number(model.draft.contract.multiplier ?? 1)) / unitInfo.divisor
    : undefined;
  return { amount, currency: majorCurrency, formatted: ticketMoney(amount, majorCurrency) };
}
/** A preview figure: "Not available" when the broker said it gives none for this order, never a zero. */
export const ticketImpactMoney = (preview: TicketViewModel["preview"], value: number | undefined, currency = "USD") =>
  value === undefined && preview?.impactSource === "unavailable" ? ticketText("Not available") : ticketMoney(value, currency);
/** The figures' source for a broker that names it: "Brokerage preview" or "Not available". */
export const ticketImpactSource = (preview: TicketViewModel["preview"]) =>
  preview?.impactSource === "broker" ? "Brokerage preview" : preview?.impactSource === "unavailable" ? "Not available" : undefined;
export const ticketTypeName: Record<string, string> = { MKT: "Market", LMT: "Limit", STP: "Stop", "STP LMT": "Stop limit", TRAIL: "Trailing stop" };
export const ticketTifName: Record<string, string> = { DAY: "Day", GTC: "Good til cancelled", IOC: "Immediate or cancel", FOK: "Fill or kill", EXTENDED_HOURS: "Extended hours", AT_THE_OPENING: "At the opening", AT_THE_CLOSE: "At the close" };
/** `selectable`: a review or receipt whose figures someone may copy by hand. */
export function TicketSection({ children, width, title, selectable = false }: { children: ReactNode; width?: number; title?: string; selectable?: boolean }) {
  const native = useUiCapabilities().nativePaneChrome;
  return <Box width={width} flexDirection="column" flexShrink={0} gap={native ? 0.35 : 0} data-gloom-selectable={selectable ? "true" : undefined}>
    {title ? <SectionHeading title={title} /> : null}{children}
  </Box>;
}
export function TicketReceiptRow({ label, value, color, width, emphasis = false }: { label: string; value: string; width: number; color?: string; emphasis?: boolean }) {
  return <KeyValueRow label={label} value={value} width={width} labelWidth={Math.min(24, Math.floor(width * 0.48))} align="right" color={color} emphasis={emphasis} />;
}
export function TicketOrderHeadline({ model: m, large = false }: { model: TicketViewModel; large?: boolean }) {
  const c = useThemeColors(); const draft = m.draft; const side = draft?.action === "SELL" ? "Sell" : "Buy";
  return <Box flexDirection="row" alignItems="center" gap={1} flexWrap="wrap">
    <FigureText part={large ? "value" : "sub"} fg={side === "Buy" ? c.marketUp : c.marketDown} style={large ? undefined : { fontSize: "var(--gloom-type-heading)", fontWeight: "var(--gloom-weight-bold)" }}>{side}</FigureText>
    <FigureText part={large ? "value" : "sub"} style={large ? undefined : { fontSize: "var(--gloom-type-heading)", fontWeight: "var(--gloom-weight-bold)" }}>{`${ticketNumber(draft?.quantity)} ${m.symbol}`}</FigureText>
  </Box>;
}
/** A bracket's exits as review and the receipt name them. They trade the other way, for the same quantity. */
export function TicketExits({ model: m, width, currency }: { model: TicketViewModel; width: number; currency: string }) {
  const draft = m.draft;
  if (draft?.orderClass !== "bracket") return null;
  const exit = (value: number | undefined) => value === undefined ? "None" : ticketMoney(value, currency);
  return <Box flexDirection="column">
    <TicketReceiptRow label="Take profit" value={exit(draft.takeProfitPrice)} width={width} />
    <TicketReceiptRow label="Stop loss" value={exit(draft.stopLossPrice)} width={width} />
  </Box>;
}
/** A spread's legs as they fill: side, contracts across all spreads, contract, and each leg's mid at this broker. */
/** `inset`: in the order form, the legs line up with the fields' labels. */
export function TicketLegs({ model: m, width, inset = false }: { model: TicketViewModel; width: number; inset?: boolean }) {
  const c = useThemeColors();
  const native = useUiCapabilities().nativePaneChrome;
  const draft = m.draft;
  if (!draft?.legs?.length) return null;
  const pad = inset && !native ? 2 : 0;
  return <Box flexDirection="column" width={width} paddingLeft={pad} data-gloom-selectable="true">
    {draft.legs.map((leg, index) => {
      const label = strategyLegLabel(leg, draft.quantity);
      const quote = m.legQuotes?.[index];
      const mid = quote && Number.isFinite(quote.bid) && Number.isFinite(quote.ask) ? (quote.bid! + quote.ask!) / 2 : undefined;
      return <Box key={index} flexDirection="row" gap={1}>
        <Text fg={leg.action === "BUY" ? c.marketUp : c.marketDown} attributes={TextAttributes.BOLD}>{label.side}</Text>
        <Text fg={c.text}>{label.contracts}</Text>
        <Box flexGrow={1} minWidth={0}><Text fg={c.text} truncate>{label.contract}</Text></Box>
        {mid !== undefined ? <Text fg={c.textDim}>{mid.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}</Text> : null}
      </Box>;
    })}
  </Box>;
}
export function TicketOrderSummary({ model: m, width, compact = false, receipt = false }: { model: TicketViewModel; width: number; compact?: boolean; receipt?: boolean }) {
  const c = useThemeColors(); const draft = m.draft; const account = m.accounts.find((a) => a.accountId === m.accountId);
  // A ticker opened by its symbol alone can carry an empty currency, which no formatter takes.
  const currency = draft?.contract.currency || account?.currency || "USD";
  const previewCurrency = ticketPreviewCurrency(m.preview, currency);
  const accountCurrency = account?.currency || heldCurrencyUnit(currency).currency || currency;
  const px = draft ? orderEstimatePrice(draft, m.quote) : undefined;
  const { amount: total, currency: totalCurrency } = ticketOrderTotal(m, currency);
  const strategy = !!draft?.legs?.length;
  const unit = strategy ? "spreads" : draft?.contract.secType === "OPT" ? "contracts" : "shares";
  // A spread changes each leg's position, which its legs list.
  const positionAfter = !strategy && m.position !== undefined && draft ? m.position + (draft.action === "SELL" ? -draft.quantity : draft.quantity) : undefined;
  const powerAfter = m.preview?.buyingPowerAfter;
  const sideColor = draft?.action === "SELL" ? c.marketDown : c.marketUp;
  // A broker that names its preview's source reports cash, credited to whoever gave the figures.
  const cash = m.preview?.impactSource ? m.preview : undefined;
  const cashTitle = `Cash · ${cash?.impactSourceLabel ?? "broker preview"}`;
  if (compact && receipt) return cash ? <Box flexDirection="column">
    <Text fg={c.textDim}>{cashTitle}</Text>
    <TicketReceiptRow label="After order" value={ticketImpactMoney(cash, cash.cashAfter, previewCurrency)} width={width} />
  </Box> : <Box flexDirection="column">
    <Text fg={c.textDim}>Buying power · broker preview</Text>
    <TicketReceiptRow label={powerAfter === undefined ? "Impact" : "After order"} value={ticketMoney(powerAfter ?? m.preview?.buyingPowerImpact, previewCurrency)} width={width} />
  </Box>;
  if (compact) return <Box flexDirection="row" justifyContent="space-between" paddingX={1} backgroundColor={c.panel}>
    <Text fg={sideColor} attributes={TextAttributes.BOLD}>{`${draft?.action ?? "BUY"} ${ticketNumber(draft?.quantity)} ${m.symbol}`}</Text>
    <Text fg={c.textBright} attributes={TextAttributes.BOLD}>{`Est. ${ticketMoney(total, totalCurrency)}`}</Text>
  </Box>;
  const rowWidth = width;
  if (receipt) return <TicketSection width={width} title="Account impact" selectable>
    <Text fg={c.textDim}>After this order fills</Text>
    {strategy ? <Box paddingY={1}><TicketLegs model={m} width={rowWidth} /></Box> : <>
      <Box paddingY={1}><FigureText>{positionAfter === undefined ? "Unknown position" : `${ticketNumber(positionAfter)} ${unit}`}</FigureText></Box>
      <TicketReceiptRow label="Current position" value={ticketNumber(m.position)} width={rowWidth} />
      <TicketReceiptRow label="Order quantity" value={`${draft?.action === "SELL" ? "−" : "+"}${ticketNumber(draft?.quantity)}`} color={sideColor} width={rowWidth} />
    </>}
    {cash ? <>
      <Box marginTop={1}><SectionHeading title={cashTitle} /></Box>
      <TicketReceiptRow label="Before order" value={ticketMoney(cash.cashBefore, previewCurrency)} width={rowWidth} />
      <TicketReceiptRow label="Broker impact" value={ticketImpactMoney(cash, cash.cashBefore !== undefined && cash.cashAfter !== undefined ? cash.cashAfter - cash.cashBefore : undefined, previewCurrency)} width={rowWidth} />
      <TicketReceiptRow label="After order" value={ticketImpactMoney(cash, cash.cashAfter, previewCurrency)} width={rowWidth} />
    </> : <>
      <Box marginTop={1}><SectionHeading title="Buying power · broker preview" /></Box>
      <TicketReceiptRow label="Before order" value={ticketMoney(m.preview?.buyingPowerBefore ?? account?.buyingPower, m.preview?.buyingPowerBefore !== undefined ? previewCurrency : accountCurrency)} width={rowWidth} />
      <TicketReceiptRow label="Broker impact" value={ticketMoney(m.preview?.buyingPowerImpact, previewCurrency)} width={rowWidth} />
      <TicketReceiptRow label="After order" value={ticketMoney(m.preview?.buyingPowerAfter, previewCurrency)} width={rowWidth} />
    </>}
  </TicketSection>;
  return <TicketSection width={width} title="Order summary" selectable>
    <TicketOrderHeadline model={m} large />
    <Text fg={c.textDim}>{`${draft?.orderClass === "oco" ? "OCO" : ticketTypeName[draft?.orderType ?? "LMT"]}${draft?.orderClass === "bracket" ? " with take profit / stop loss" : ""} · ${ticketTifName[draft?.tif ?? "DAY"] ?? draft?.tif}${draft?.outsideRth ? " · Outside RTH" : ""}`}</Text>
    <Box flexDirection="column" paddingY={1}><Text fg={c.textDim}>Estimated order value</Text><FigureText>{ticketMoney(total, totalCurrency)}</FigureText></Box>
    {strategy ? <TicketLegs model={m} width={rowWidth} /> : null}
    <TicketReceiptRow label="Quantity" value={`${ticketNumber(draft?.quantity)} ${unit}`} width={rowWidth} />
    <TicketReceiptRow label={strategy ? draft?.action === "SELL" ? "Net credit" : "Net debit" : "Price"} value={draft?.orderType === "MKT" ? "At market" : ticketMoney(px, currency)} width={rowWidth} />
    {m.phase === "result" ? <Text fg={c.textDim}>Estimates from order preview</Text> : null}
    <TicketReceiptRow label="Fees / commission" value={m.preview || m.phase === "result" ? `${ticketMoney(m.preview?.fees, previewCurrency)} / ${ticketMoney(m.preview?.commission, m.preview?.commissionCurrency ?? previewCurrency)}` : "At review"} width={rowWidth} />
    <TicketReceiptRow label="Broker power after" value={ticketMoney(powerAfter, previewCurrency)} width={rowWidth} />
    {strategy ? null : <TicketReceiptRow label="Position after" value={positionAfter === undefined ? "Not reported" : `${ticketNumber(positionAfter)} ${unit}`} width={rowWidth} />}
    {m.phase !== "result" ? <Box marginTop={1}><Notice variant="callout" tone="warning">{m.quoteData !== "realtime" ? "Delayed broker quote. Execution prices may differ." : "Final cost and availability are checked at review."}</Notice></Box> : null}
  </TicketSection>;
}
export function TicketStatus({ model: m, width }: { model: TicketViewModel; width: number }) {
  const native = useUiCapabilities().nativePaneChrome;
  const c = useThemeColors(); const status = m.result?.status.toUpperCase() ?? "UNKNOWN";
  const filled = status === "FILLED"; const partial = status === "PARTIALLY_FILLED"; const active = !["UNKNOWN", "REJECTED", "CANCELLED", "CANCELED", "PENDING_CANCEL"].includes(status);
  const currentStep = filled ? 2 : ["SUBMITTED", "PENDING_NEW"].includes(status) ? 0 : 1;
  return <Box flexDirection="column" gap={native ? 0.35 : 0}>
    {active ? <Box flexDirection="row" gap={1}>{["Submitted", "Working", "Filled"].map((label, index) =>
      <Text key={label} fg={index <= currentStep ? c.positive : c.textDim} attributes={index === currentStep ? TextAttributes.BOLD : undefined}>{`${index ? "· " : ""}${label}`}</Text>)}</Box> : null}
    {partial || filled ? <>
      <RatioBar width={Math.max(10, width)} ratio={(m.result?.filled ?? 0) / Math.max(1, m.result?.quantity ?? 1)} color={c.positive} track thickness={6} />
      <Text fg={c.text} wrapText>{`${ticketNumber(m.result?.filled)} of ${ticketNumber(m.result?.quantity)} filled · Avg. ${ticketMoney(m.result?.avgFillPrice, m.draft?.contract.currency)}`}</Text>
    </> : null}
    {status === "UNKNOWN" ? <Notice variant="callout" tone="warning">
      {m.result?.orderId ? "Not confirmed yet. Checking with the broker." : "Not confirmed. Check open orders before placing it again."}</Notice> : null}
    {status === "REJECTED" ? <Notice variant="callout" tone="negative">{m.error ?? m.result?.warningText ?? "The broker rejected this order. Check the order before trying again."}</Notice> : null}
    {status === "PENDING_CANCEL" ? <Notice variant="callout" tone="warning">Cancellation requested. The order can still fill until the broker confirms.</Notice> : null}
  </Box>;
}
