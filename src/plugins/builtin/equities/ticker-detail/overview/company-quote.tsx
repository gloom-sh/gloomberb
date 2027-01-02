import { displayQuoteBookTime } from "../../../../../components/price-selector-display";
import { useAppLanguage } from "../../../../../i18n/react";
import { useState, type ReactNode } from "react";
import { Button, ExternalLinkText, PaneLinkMenu } from "../../../../../components";
import { CompanyLogo } from "../../../../../components/company-logo";
import { usePriceTick } from "../../../../../components/quote-flash";
import { tickTextProps } from "../../../../../components/ui/tick";
import { useReaderClockZone } from "../../../../../components/use-reader-clock-zone";
import { t, tf } from "../../../../../i18n";
import { formatMarketChangeWithCurrency, formatMarketPriceWithCurrency, type MarketFormatOptions } from "../../../../../market-data/market/format";
import { quoteFeedDelayMinutes } from "../../../../../market-data/market/freshness";
import { getRegularSessionDisplay, quoteHeadlineTime } from "../../../../../market-data/market/status";
import { formatDatedReaderClock } from "../../../../../market-data/quotes/time";
import { colors, priceColor } from "../../../../../theme/colors";
import { shortCompanyName } from "../../../../../tickers/company-name";
import type { Quote } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import { formatDay } from "../../../../../utils/day-format";
import { displayWidth, formatCurrency, formatPercentRaw, formatTradeSize, MISSING_VALUE, truncateToDisplayWidth } from "../../../../../utils/format";
import { formatReaderClockLabel, formatReaderDayTime, readerDate } from "../../../../../utils/utc-time";
import { usePluginState } from "../../../../runtime";
import type { AskFeedCard } from "../../../shared/signals/signal-feed";
import { SignalPanel } from "../../../shared/signals/signal-research";
import { WatchCompany } from "./company-actions";
import { FundamentalsGrid, quoteBookPrices } from "./components";
import { OverviewLink } from "./links";
import type { useEuropePrice } from "./use-europe-price";
import { quoteText } from "./quote-labels";
import type { StatField } from "./types";

/** Space for a readable signal, the price ladder and their gutter. Smaller panes put the signal below both quote columns. */
const SIGNAL_BESIDE_QUOTE_MIN = 84;
/** The watch control beside a name, with its gap: "✓ Watching". */
const WATCH_CELLS = 13;
/** Between the company and its prices. */
const pairGap = (width: number) => width < 60 ? 2 : 4;

interface QuoteProps {
  ticker: TickerRecord;
  name: string;
  originalName?: string;
  savedName?: string;
  listingCode?: string;
  venue: string;
  quoteCurrency?: string;
  width: number;
  quote: Quote;
  europe: ReturnType<typeof useEuropePrice>;
  options: MarketFormatOptions;
  close: boolean;
  referenceLabel: string;
  volume?: StatField;
  session: (breakdown: ReactNode, minuteTime: string) => ReactNode;
  changeBasis: string;
  metadata: string[];
  extended?: { label: string; value: string };
  profile: StatField[];
  description?: string;
  source?: { url: string; publisher: string } | null;
  feature?: AskFeedCard;
  openSignals: () => void;
  /** The figures that stand under the name, beside the prices (quoteFiguresWidth). */
  figures?: ReactNode;
  /** The day and 52-week ranges, under the prices when the figures stand beside them. */
  ranges?: (width: number) => ReactNode;
}

/** About starts with the business. The full profile also includes identifiers and filing metadata. */
function CompanyProfile({ profile, description, source, width, name, originalName, listingCode, venue, quoteCurrency }:
  Pick<QuoteProps, "profile" | "description" | "source" | "width" | "name" | "originalName" | "listingCode" | "venue" | "quoteCurrency">) {
  const [full, setFull] = useState(false);
  const { nativePaneChrome } = useUiCapabilities();
  const columns = width >= 108 ? 3 : width >= 68 ? 2 : 1;
  const original = originalName?.trim();
  const identity = original && original !== name ? [
    listingCode ? `${t("Code")} ${listingCode}` : "",
    venue ? `${t("Exchange")} ${venue}` : "",
    quoteCurrency ? `${t("Quote currency")} ${quoteCurrency}` : "",
    `${t("Original name")} ${original}`,
  ].filter(Boolean).join(" · ") : "";
  const site = profile.find((field) => field.label === "Website");
  const sic = profile.find((field) => field.label === "SIC");
  const facts = profile.filter((field) => field !== site && field !== sic).map((field) => {
    if (field.label === "FY End") return { ...field, label: "Fiscal year end" };
    return field;
  });
  const long = !!description && description.length > 400;
  const excerpt = long ? description.slice(0, 380).replace(/\s+\S*$/, "") : "";
  const sentence = excerpt.replace(/([.!?。])\s+[^.!?。]*$/, "$1");
  const summary = sentence.length >= 100 && /[.!?。]$/.test(sentence) ? sentence : excerpt + "…";
  const expand = !!description && (long || facts.length > 0 || !!sic);
  return <Box flexDirection="column" data-gloom-role="company-profile"
    style={nativePaneChrome ? { gap: "var(--gloom-space-sm)" } : undefined}>
    {identity && <Text fg={colors.textDim} wrapMode="word" wrapText>{identity}</Text>}
    {description && <Text fg={colors.text} wrapMode="word" wrapText
      style={nativePaneChrome ? { fontFamily: "var(--gloom-font-reading)", fontSize: "var(--gloom-type-body)", lineHeight: 1.4 } : undefined}>
      {full || !long ? description : summary}
    </Text>}
    {(full || !expand) && <>
      {facts.length > 0 && <FundamentalsGrid fields={facts} width={width} columns={columns} columnGap={5} expandedLabels />}
      {sic && <Text wrapText fg={colors.textDim}>{[t("SIC") + " " + sic.value, sic.detail].filter(Boolean).join(" · ")}</Text>}
    </>}
    {(expand || site?.url || source) && <Box flexDirection="row" columnGap={3} flexWrap="wrap">
      {expand && <OverviewLink label={t("Full profile")} text={full ? t("Show less") : t("Full profile")} expanded={full} onPress={() => setFull(!full)} />}
      {site?.url && <ExternalLinkText url={site.url} label={site.value} />}
      {source && source.url !== site?.url && <ExternalLinkText url={source.url} label={source.publisher} />}
    </Box>}
  </Box>;
}

type QuoteLayoutProps = Pick<QuoteProps, "ticker" | "width" | "quote" | "options" | "feature" | "close" | "europe">;

/** The header's texts and column widths: the prices on the right, and the company, its figures or a signal beside them. */
function companyQuoteLayout({ ticker, width, quote, options, feature, close, europe }: QuoteLayoutProps, native: boolean) {
  const { minute, eligible } = europe;
  const headline = minute ?? quote;
  const regular = getRegularSessionDisplay(headline)!;
  const book = !minute && (quote.ask != null || quote.bid != null);
  const { askPrice, bidPrice, spreadText } = quoteBookPrices(quote, options);
  const price = (value: number | undefined) => formatMarketPriceWithCurrency(value, quote.currency, options);
  const last = price(regular.price);
  const amount = regular.change != null ? formatMarketChangeWithCurrency(regular.change, quote.currency || ticker.metadata.currency, options, regular.price) : "";
  const percent = regular.changePercent != null ? formatPercentRaw(regular.changePercent) : "";
  const change = [amount, percent].filter(Boolean).join(" ");
  const delay = eligible && quoteFeedDelayMinutes(quote);
  const homeLabel = close ? quoteText("Close") : delay ? tf("{minutes}m delay", { minutes: delay }) : quoteText("Last");
  const label = minute ? "Cboe · 1m" : homeLabel;
  const bookCells = book ? Math.max(displayWidth(askPrice), displayWidth(bidPrice)) : 0;
  const priceCells = Math.max(bookCells, Math.ceil(displayWidth(last) * (native ? width < 50 ? 1.18 : 1.35 : 1)));
  const labelCells = Math.max(displayWidth(label), displayWidth(t("Ask")), displayWidth(t("Bid")));
  const sizeText = (size?: number, compact = false) => size != null && size > 0 ? formatTradeSize(size, { compact }) + " ×" : "";
  const askSize = quote.ask != null ? quote.askSize : undefined;
  const bidSize = quote.bid != null ? quote.bidSize : undefined;
  const minSide = book ? Math.max(displayWidth(percent || amount), displayWidth(sizeText(askSize, true)), displayWidth(sizeText(bidSize, true)))
    : displayWidth(percent || amount);
  // Reserve space for Breakdown beside the delay, and for the logo and name beside the quote.
  const minBook = Math.max(23, labelCells + priceCells + minSide + 2);
  const identityMin = 17;
  const beside = !!feature && width >= SIGNAL_BESIDE_QUOTE_MIN;
  const pair = !beside && width >= minBook + identityMin;
  const bookWidth = !pair && !beside ? width : Math.min(width - (pair ? identityMin : 0),
    Math.max(minBook, Math.min(34, Math.floor(width * 0.55)), Math.floor(width * 0.32)));
  const featureWidth = beside ? width - bookWidth - 5 : width;
  const sideRoom = bookWidth - priceCells - labelCells - 2;
  const move = [change, percent || amount].find((text) => displayWidth(text) <= sideRoom) ?? "";
  const quantity = (size?: number) => [sizeText(size), sizeText(size, true)].find((text) => displayWidth(text) <= sideRoom) ?? "";
  return { minute, headline, regular, book, askPrice, bidPrice, spreadText, price, last, change, homeLabel, label, priceCells,
    beside, pair, bookWidth, featureWidth, move, sizeText, quantity, askSize, bidSize, identityWidth: pair ? width - bookWidth - pairGap(width) : 0 };
}

/** Narrower than this (a phone) the ranges and figures would lose digits beside each other, so they keep their own rows. */
const FIGURES_BESIDE_QUOTE_MIN = 60;

/** Cells beside the prices for the company's own figures; 0 where the header has no room for them. */
export function quoteFiguresWidth(props: QuoteLayoutProps, native: boolean): number {
  return props.width >= FIGURES_BESIDE_QUOTE_MIN ? companyQuoteLayout(props, native).identityWidth : 0;
}

export function CompanyQuote(props: QuoteProps) {
  const language = useAppLanguage();
  useReaderClockZone();
  const { ticker, width, name, venue, quoteCurrency, quote, volume, feature, session } = props;
  const { nativePaneChrome: native, cellHeightPx = 18, cellWidthPx = 8 } = useUiCapabilities();
  const [showProfile, setShowProfile] = useState(false);
  // One local preference across company Overviews, independent of the current ticker and About.
  const [detailed, setDetailed] = usePluginState("overview:price-breakdown", false);
  const toggleBreakdown = () => setDetailed((open) => !open);
  const layout = companyQuoteLayout(props, native === true);
  const { minute, headline, regular, book, askPrice, bidPrice, spreadText, price, last, change, homeLabel, label, priceCells,
    beside, pair, bookWidth, featureWidth, move, sizeText, quantity, askSize, bidSize, identityWidth } = layout;
  const tick = usePriceTick(ticker.metadata.ticker, regular.price);
  const logoRows = width < 60 ? 1.3 : 1.6;
  const at = quoteHeadlineTime(headline);
  const stamp = Number.isFinite(at) && at > 0 ? formatDay(readerDate(at)) + " · " + formatReaderClockLabel(at, true) : "";
  const hasProfile = !!props.description || props.profile.length > 0;
  const compact = pair && width - bookWidth < 45;
  const venueLabel = [venue, quoteCurrency].filter(Boolean).join(" · ");
  const nameRoom = width - (pair ? bookWidth + pairGap(width) : 0)
    - (native ? Math.ceil(logoRows * cellHeightPx / cellWidthPx) + 1 : 0)
    - (compact || !hasProfile ? 0 : displayWidth(t("About")) + 4)
    - (pair ? 0 : width >= 60 ? Math.max(14, displayWidth(ticker.metadata.ticker) + 11) : 13);
  const short = shortCompanyName(name) || name;
  // Watch stands on the line of the other facts about the company, on its own under them only where that is full.
  const watchBeside = pair && !compact && nameRoom - WATCH_CELLS >= displayWidth(short);
  const room = nameRoom - (watchBeside ? WATCH_CELLS : 0);
  const company = displayWidth(name) + (compact ? 0 : displayWidth(venueLabel) + 2) <= room ? name : short;
  const showVenue = !!venueLabel && !compact && displayWidth(venueLabel) + Math.min(7, displayWidth(company)) + 2 <= room;
  const about = hasProfile && <OverviewLink label={t("About")} expanded={showProfile} onPress={() => setShowProfile(!showProfile)} />;
  const watch = <WatchCompany ticker={ticker} />;
  const identity = <Box flexDirection="column" minWidth={0}>
    <Box flexDirection="row" alignItems="center" gap={1} minWidth={0}>
      <CompanyLogo symbol={ticker.metadata.ticker} exchange={ticker.metadata.exchange} assetCategory={quote.instrumentType}
        name={name} width={cellHeightPx * logoRows / cellWidthPx} height={logoRows} style={{ marginRight: 0 }} />
      {company && <Text fg={colors.textBright}
        title={props.originalName && props.originalName !== name ? `${name} · ${props.originalName}` : name}
        attributes={TextAttributes.BOLD}>
        {truncateToDisplayWidth(company, Math.max(1, room - (showVenue ? displayWidth(venueLabel) + 2 : 0)))}
      </Text>}
      {showVenue && <Text fg={colors.textDim}>{venueLabel}</Text>}
      {!compact && about}
      {watchBeside && <Box marginLeft={1}>{watch}</Box>}
    </Box>
    {compact && <Box flexDirection="row" alignItems="center" columnGap={2} flexWrap="wrap">
      {venueLabel && <Text fg={colors.textDim}>{venueLabel}</Text>}{about}{watch}
    </Box>}
  </Box>;
  const row = (title: string, value: string, middle: string, ink: string, lead = false) => (
    <Box flexDirection="row" alignItems="center" height={1} width={bookWidth} flexShrink={0} gap={1}>
      <Text fg={lead ? colors.textBright : colors.textDim} attributes={lead ? TextAttributes.BOLD : undefined}>{title}</Text>
      <Box flexGrow={1} flexBasis={0} flexDirection="row" justifyContent="flex-end">
        {middle && <Text fg={lead ? priceColor(regular.change ?? 0) : colors.textDim}>{middle}</Text>}
      </Box>
      <Box flexDirection="row" justifyContent="flex-end" width={priceCells}>
        <Text fg={ink} attributes={lead ? TextAttributes.BOLD : undefined}
          {...tickTextProps(lead ? tick : undefined, native === true, colors,
            lead ? { fontSize: width < 50 ? "var(--gloom-type-body)" : "var(--gloom-type-heading)", lineHeight: 1 } : undefined)}>{value}</Text>
      </Box>
    </Box>
  );
  const signal = feature && <SignalPanel key={feature.id} card={feature} surface="ticker" width={featureWidth}
    featured openAll={props.openSignals} />;
  const mid = quote.bid != null && quote.ask != null && quote.ask >= quote.bid ? (quote.ask + quote.bid) / 2 : undefined;
  // The midpoint of a one-tick spread needs another decimal place.
  const detailPrice = (value: number) => formatCurrency(value, quote.currency, 8);
  const bookTime = displayQuoteBookTime(quote, language) || null;
  const fields: StatField[] = [
    ...(headline.previousClose != null ? [{ label: props.referenceLabel, value: price(headline.previousClose) }] : []),
    ...(quote.open != null ? [{ label: quoteText("Open"), value: detailPrice(quote.open) }] : []),
    ...(volume ? [volume] : []),
    ...(spreadText !== MISSING_VALUE ? [{ label: quoteText("Spread"), value: spreadText }] : []),
    ...(mid != null ? [{ label: quoteText("Midpoint"), value: detailPrice(mid) }] : []),
    ...(change && move !== change ? [{ label: quoteText("Change"), value: change }] : []),
  ];
  // The trade, extended print and book can all come from different sessions and feeds.
  const bookDetail = (value: string, size?: number) => value !== MISSING_VALUE && (minute || (size && quantity(size) !== sizeText(size)))
    ? [sizeText(size), value].filter(Boolean).join(" ") : "";
  const readings = [
    { label, value: [stamp && formatDatedReaderClock(at), props.changeBasis, ...props.metadata].filter(Boolean).join(" · ") },
    minute && { label: homeLabel, value: [venue, price(quote.price), formatDatedReaderClock(quote.lastUpdated)].filter(Boolean).join(" · ") },
    props.extended,
    { label: quoteText("Bid/ask"), value: bookTime },
    { label: quoteText("Ask"), value: bookDetail(askPrice, askSize) },
    { label: quoteText("Bid"), value: bookDetail(bidPrice, bidSize) },
  ].filter((item): item is { label: string; value: string } => !!item?.value);
  // In a narrow panel share one date only when every timestamp actually carries it.
  const day = stamp && width < 65 ? formatReaderDayTime({ time: Date.parse(readerDate(at)), dateOnly: true }, 0) : "";
  const sharedDay = day && (bookTime || props.extended) && readings.every(({ value }) => value.startsWith(day + " ")) ? day : "";
  const readingWidth = Math.max(0, ...readings.map((item) => displayWidth(item.label)));
  const hasDetails = fields.length > 0 || readings.length > 0;
  const priceRow = row(label, last, move, colors.textBright, true);
  const minuteTime = minute ? formatReaderClockLabel(minute.lastUpdated) : "";
  const priceLabel = [label, last, change, stamp].filter(Boolean).join(" ");
  const action = detailed ? quoteText("Hide price breakdown") : quoteText("Show price breakdown");
  const ladder = <Box flexDirection="column" width={bookWidth} alignItems="flex-end" data-gloom-role="quote-book"
    style={native ? { gap: "var(--gloom-space-xs)" } : undefined}>
    {book && row(quoteText("Ask"), askPrice, quantity(askSize), quote.ask == null ? colors.textMuted : colors.marketDown)}
    {hasDetails ? <Button label={priceLabel + " · " + action} title={tf("{action} · {label}", { action, label: priceLabel })}
      width={bookWidth} expanded={detailed} compact flush stopPropagation variant="plain" onPress={toggleBreakdown}>
      {priceRow}
    </Button> : priceRow}
    {book && row(quoteText("Bid"), bidPrice, quantity(bidSize), quote.bid == null ? colors.textMuted : colors.marketUp)}
    {session(hasDetails && <OverviewLink label={quoteText("price breakdown")} text={bookWidth >= 29 ? quoteText("Price breakdown") : quoteText("Breakdown")}
      expanded={detailed} onPress={toggleBreakdown} />, minuteTime)}
  </Box>;
  return <PaneLinkMenu>
    <Box flexDirection="column" flexShrink={0} style={native ? { gap: "var(--gloom-space-md)" } : undefined}>
      {!pair && <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>{identity}{watch}</Box>}
      <Box flexDirection="row" gap={beside ? 5 : pairGap(width)} justifyContent="space-between" alignItems="flex-start">
        {beside && <Box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}>{signal}</Box>}
        {pair && <Box flexDirection="column" flexGrow={1} flexBasis={0} alignItems="flex-start" minWidth={0}
          style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>{identity}{!compact && !watchBeside && watch}
          {props.figures && <Box width={native ? "100%" : identityWidth}>{props.figures}</Box>}</Box>}
        {props.ranges ? <Box flexDirection="column" flexShrink={0} width={bookWidth}
          style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>{ladder}{props.ranges(bookWidth)}</Box> : ladder}
      </Box>
      {props.savedName && <Text fg={colors.textDim} wrapText wrapMode="word">{t("Saved name")} · {props.savedName}</Text>}
      {hasDetails && detailed && <Box flexDirection="column" data-gloom-role="quote-details"
        style={native ? { gap: "var(--gloom-space-sm)" } : undefined}>
        {fields.length > 0 && <FundamentalsGrid fields={fields} width={width} columns={width >= 100 ? 3 : width >= 65 ? 2 : 1} columnGap={5} expandedLabels />}
        <Box flexDirection="column">
          {sharedDay && <Text fg={colors.textDim}>{sharedDay}</Text>}
          {readings.map((item) => <Box key={item.label} flexDirection="row" gap={2}>
            <Text width={readingWidth} fg={colors.textDim}>{item.label}</Text>
            <Box flexGrow={1} flexBasis={0} minWidth={0}>
              <Text fg={colors.text} wrapText wrapMode="word">{sharedDay ? item.value.slice(sharedDay.length + 1) : item.value}</Text>
            </Box>
          </Box>)}
        </Box>
      </Box>}
      {showProfile && <CompanyProfile {...props} />}
      {!beside && signal && <Box flexDirection="column" marginTop={!native && props.figures ? 1 : 0}>{signal}</Box>}
    </Box>
  </PaneLinkMenu>;
}
