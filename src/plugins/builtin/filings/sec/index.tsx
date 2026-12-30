import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PluginModule } from "../../plugin-module";
import type { SecFilingDocument, SecFilingItem } from "../../../../types/data-provider";
import { apiClient } from "../../../../api-client";
import type {
  CloudDisclosureDocumentPayload,
  CloudDisclosureSummaryPayload,
} from "../../../../api-client/disclosures";
import { useAsyncResource } from "../../../../public/react";
import { emptyOwnershipArchive, exchangeFilingForms, exchangeFilingHistoryLimit, localFilingListing, localFilingRows, PRESENTATIONS_FORM, RECENT_EXCHANGE_FILING_LIMIT, sharedFilingSource, showsAllFilings } from "./exchange-filings";
import { useNoQuoteEnding, useResolvedEntryValue, useSecFilingDocuments, useSecFilingsQuery, useTickerFinancials } from "../../../../market-data/hooks";
import { noQuoteLastTradeNote } from "../../../../tickers/listing-fate";
import { registeredName } from "../../../../tickers/company-name";
import { getSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { useShortcut } from "../../../../react/input";
import { isPlainKey } from "../../../../utils/keyboard";
import { logFailure } from "../../../../utils/log-failure";
import { instrumentFromTicker } from "../../../../market-data/request-types";
import { useDebouncedPluginPaneState, usePluginAppActions, usePluginPaneState } from "../../../runtime";
import { usePaneSettingValue } from "../../../../state/app/context";
import { Box, Text, useRendererHost, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { FILL_REST } from "../../../../components/ui/fill";
import { t, tc, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { EmptyState, ExternalLinkText, FeedDataTableStackView, PaneLinkMenu, QueryBar, Spinner, TickerBadgeList, usePaneNoticeFooter, useTableLoadMore, type FeedDataTableItem, type FeedDataTableTimeColumn, type PaneHint, type QueryBarFilter } from "../../../../components";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { useCompanyDataFooter, usePaneStatusLinkFooter } from "../../../../components/layout/pane/status-footer";
import { displayWidth } from "../../../../utils/format";
import { formatFilingDate } from "../../../../utils/datetime-format";
import { formatDayTime, formatDaysInText, isoDaysInText } from "../../../../utils/day-format";
import type { DetailFact } from "../../../../components/reader/detail-reader";
import type { ThemeColors } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import {
  formatDisclosureReaderMarkdown,
  type DisclosureReaderDocumentState,
  type DisclosureReaderSummaryState,
} from "../../shared/disclosure-reader";
import { useOpenDescription } from "../../shared/open-description";
import { toneColor } from "../../shared/research-cells";
import { displayTickerKey, parsePublicTickerKey, publicTickerKey } from "../../../../utils/exchanges";
import { hasFundFactsAbroad, mayBeFundViewTicker, mayBeSecEquityListing, mayBeUsEquityOrFundTicker, noSecReportsNotice, nonUsSecListingVenue, secFilingFocusStep, secFilingItemCodes, US_FUND_FACTS_ONLY } from "../../../../utils/sec";
import { fundAbroadProfile, fundFactsKey, venueAbroad, type FundAbroadProfile } from "./fund-abroad";
import { formatExchangeReleaseDate, listingAnnouncementsPage, type ExchangeAnnouncementsPage } from "../../../../utils/exchange-announcements";
import { form4TradeText, isOtherIssuerForm4, pricingSupplementTest } from "../../../../utils/sec-filings";
import { formatInsiderName } from "../insider/display";
import { filingStorySource, useFilingStories, type FilingStory } from "../insider/filing-stories";
import { parseForm4Filing } from "../insider/insider-data";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import {
  buildInsiderTransactionDetailBody,
  renderFilingNotice,
} from "./filing-display";
import {
  documentContentKey,
  documentHeading,
  formatCompactDocumentLabel,
  isDefaultVisibleFilingDocument,
  isInlineExhibitDocument,
  filingPreviewTruncated,
} from "./filing-documents";
import {
  buildFilingContentPreviews,
  buildInlineFilingContentTargets,
  useSecFilingContentCache,
} from "./filing-content";
import { CLOUD_SESSION_REQUIRED, isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { SignInWall } from "../../../cloud-ui";
import { ETF_FORMS_SETTING, filterFilingsByForms, fundSeriesFilings, parseFormsSetting, SEC_FILING_FETCH_LIMIT } from "./forms";
import { fundHeadless, secHeadless } from "./headless";
import { FundFactsSummary, FundViewNotice, useFundFacts } from "./fund-facts-view";
import { fundFactPublishers, fundFactsCache, listNames } from "./fund-facts";
import {
  ALL_FORMS,
  COMPANY_FORM_GROUPS,
  filingTone,
  filterFilingsByGroup,
  FUND_FORM_GROUPS,
  getFilingDisplayTitle,
  getFilingColumnText,
  getFormDescription,
  getMeaningfulPrimaryDescription,
  secFilingIssuers,
  secIssuerLabel,
  secReportedAcceptance,
} from "./model";
import { ownerNames, rowSummary, rowSummaryTarget } from "./row-summaries";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { createSecFilingSearchProvider, resetSecFilingFocusRequests, useSecFilingFocusRequest } from "./command-bar-search";


const SEC_FILING_PAGE_SIZE = 50;
/** Each row is dated by the day EDGAR filed it, as every filing list reads. */
const FILED_COLUMN: FeedDataTableTimeColumn = { label: "Filed", width: 12, format: formatFilingDate };
const NO_FILINGS: SecFilingItem[] = [];
const OWNERSHIP_FORMS = new Set(["3", "4", "5"]);
/** At most this many rows on screen have their insider forms and fund flow notices read for their row text. */
const OWNERSHIP_ROWS_READ = 40;

function formatFiledAt(filing: SecFilingItem): string {
  return formatFilingDate(filing.filingDate);
}

function buildDetailBody(filing: SecFilingItem): string {
  const items = secFilingItemCodes(filing.items);
  const sections = [
    getMeaningfulPrimaryDescription(filing),
    items ? `${t("Items")}: ${items}` : undefined,
    filing.primaryDocument ? `Primary document: ${filing.primaryDocument}` : undefined,
  ].filter((value): value is string => !!value && value.trim().length > 0);

  return sections.length > 0
    ? sections.join("\n\n")
    : "No additional SEC filing description is available for this entry.";
}

function buildDetailBodyWithDocuments({
  filing,
  documents,
  documentsLoading,
  documentsError,
  previews,
  contentErrors,
  primaryContent,
}: {
  filing: SecFilingItem;
  documents: SecFilingDocument[];
  documentsLoading: boolean;
  documentsError: string | null;
  contentErrors: Map<string, string>;
  previews: Map<string, string | null>;
  primaryContent: string;
}): string {
  const lines: string[] = [];
  lines.push(tc("sec:", "Documents"));
  if (documentsError && documents.length === 0) {
    lines.push(`${t("Filing documents unavailable")}: ${documentsError}`);
  } else if (documentsLoading && documents.length === 0) {
    lines.push(t("Loading filing documents..."));
  } else if (documents.length === 0) {
    lines.push(t("No filing documents were listed for this filing."));
  } else {
    const visibleDocuments = documents.filter(isDefaultVisibleFilingDocument);
    lines.push(...visibleDocuments.map(formatCompactDocumentLabel));
    const hiddenCount = documents.length - visibleDocuments.length;
    if (hiddenCount > 0) lines.push(`+ ${hiddenCount} support documents hidden`);
  }

  const exhibits = documents.filter(isInlineExhibitDocument);
  if (exhibits.length > 0) {
    lines.push("", t("Inline Exhibits"));
    for (const document of exhibits) {
      const key = documentContentKey(filing, document);
      const hasContent = previews.has(key);
      const content = previews.get(key);
      lines.push("", documentHeading(document));
      lines.push(contentErrors.has(key) && !content
        ? `${t("Exhibit content unavailable")}: ${contentErrors.get(key)}`
        : hasContent ? content || t("Readable document content was not available for this exhibit.")
        : t("Loading exhibit content..."));
    }
  }

  lines.push("", t("Primary Filing Content"), primaryContent);
  return lines.join("\n");
}

function buildForm4Detail(content: string | null, filing: SecFilingItem): string {
  if (!content) return buildDetailBody(filing);
  const transactions = parseForm4Filing(filing, content);
  const tx = transactions[0];
  if (!tx) return buildDetailBody(filing);

  const lines: string[] = [];
  lines.push(`Insider: ${formatInsiderName(tx.reportedName)}`);
  if (tx.title) lines.push(`Title: ${tx.title}`);
  for (const [index, transaction] of transactions.entries()) {
    if (transactions.length > 1) lines.push("", `Transaction ${index + 1}`);
    lines.push(buildInsiderTransactionDetailBody(transaction));
    if (transaction.valueNote) lines.push(transaction.valueNote);
  }
  return lines.join("\n");
}

function toFeedItems(
  colors: ThemeColors,
  issuerTicker: { symbol: string; open: () => void } | null,
  showIssuer: boolean,
  filings: SecFilingItem[],
  selectedAccessionNumber: string | undefined,
  contentCache: Map<string, string | null>,
  loadingContent: boolean,
  selectedDocuments: SecFilingDocument[],
  loadingDocuments: boolean,
  documentsError: string | null,
  contentErrors: Map<string, string>,
  previews: Map<string, string | null>,
  /** The stories that report the open filing, a Form 4, each a fact that opens it. */
  openStories: { accession: string; stories: readonly FilingStory[]; open: (story: FilingStory) => void } | null = null,
): FeedDataTableItem[] {
  // A Form 144 names its seller freely; the insider forms read beside it say which way round.
  const knownOwners = filings.flatMap((filing) => [
    ...ownerNames(filing.form, contentCache.get(filing.accessionNumber)),
    ...(filing.form4?.ownerName ? [filing.form4.ownerName] : []),
  ]);
  return filings.map((filing) => {
    const displayTitle = getFilingDisplayTitle(filing);
    const acceptedAt = secReportedAcceptance(filing);
    const formDesc = getFormDescription(filing.form);
    const hasFetchedContent = contentCache.has(filing.accessionNumber);
    const fetchedContent = contentCache.get(filing.accessionNumber);
    const isOwnership = OWNERSHIP_FORMS.has(filing.form.trim());
    const preview = previews.get(filing.accessionNumber);
    const fallbackBody = hasFetchedContent && !loadingContent && !preview
      ? `${buildDetailBody(filing)}\n\n${t("Readable filing content was not available for this document.")}`
      : buildDetailBody(filing);

    // An insider form read once says who traded and how, a fund's 24F-2NT its
    // year's flows; the row says it too.
    const summaryTarget = rowSummaryTarget(filing);
    const readSummary = summaryTarget ? rowSummary(filing.form, contentCache.get(summaryTarget.accessionNumber), knownOwners) : null;
    const form4Detail = isOwnership && hasFetchedContent
      ? buildForm4Detail(fetchedContent ?? null, filing)
      : null;
    const selected = filing.accessionNumber === selectedAccessionNumber;
    const primaryDetailBody = loadingContent && selected
      ? "Loading filing content..."
      : contentErrors.has(filing.accessionNumber) && !fetchedContent
        ? `Filing content unavailable: ${contentErrors.get(filing.accessionNumber)}`
        : form4Detail ?? preview ?? fallbackBody;
    const detailBody = selected
      ? buildDetailBodyWithDocuments({
          filing,
          documents: selectedDocuments,
          documentsLoading: loadingDocuments,
          documentsError,
          previews,
          contentErrors,
          primaryContent: primaryDetailBody,
        })
      : form4Detail ?? fallbackBody;

    const enrichedTitle = formDesc
      ? `${displayTitle} — ${formDesc}`
      : displayTitle;
    // A Form 4 the company filed as an owner of another company's shares names that company only in its trade.
    const summary = (isOtherIssuerForm4(filing) ? form4TradeText(filing) : null) ?? readSummary?.title ?? getFilingColumnText(filing);
    const direction = readSummary?.direction ?? (filing.form4?.side === "buy" || filing.form4?.side === "sell" ? filing.form4.side : null);
    const items = secFilingItemCodes(filing.items);
    const facts: DetailFact[] = [
      { label: "Issuer", value: filing.companyName || "Name unavailable" },
      ...(issuerTicker ? [{ label: "Ticker", value: issuerTicker.symbol, link: { label: tf("Open {ticker}", { ticker: issuerTicker.symbol }), onOpen: issuerTicker.open } }] : []),
      { label: "CIK", value: filing.cik },
      { label: "Form", value: formDesc ? `${filing.form} · ${formDesc}` : filing.form, color: toneColor(filingTone(filing, direction), colors) },
      { label: "Filed", value: formatFiledAt(filing) },
      ...(acceptedAt ? [{ label: "SEC-reported acceptance", value: acceptedAt }] : []),
      ...(items ? [{ label: "Items", value: items }] : []),
      { label: "Accession", value: filing.accessionNumber },
      ...(openStories?.accession === filing.accessionNumber
        ? openStories.stories.map((story) => ({
          label: "Story",
          value: `${story.headline} (${filingStorySource(story)})`,
          link: { label: `Open story: ${story.headline}`, onOpen: () => openStories.open(story) },
        }))
        : []),
    ];

    // A ticker shared by several filers names the filer on each row. A period end or fund year reads day first
    // and exports as its ISO day.
    const title = formatDaysInText(showIssuer && filing.companyName ? `${filing.companyName}: ${summary}` : summary);
    const titleValue = isoDaysInText(title);
    return {
      id: filing.accessionNumber,
      eyebrow: filing.form,
      eyebrowColor: toneColor(filingTone(filing, direction), colors),
      title,
      ...(titleValue !== title ? { titleValue } : {}),
      timestamp: filing.filingDate,
      detailTitle: enrichedTitle,
      detailFacts: facts,
      detailMeta: [
        secIssuerLabel(filing),
        `${t("Filed")} ${formatFiledAt(filing)}`,
        ...(acceptedAt ? [`${t("SEC-reported acceptance")} ${acceptedAt}`] : []),
        `${t("Accession")} ${filing.accessionNumber}`,
        ...(secFilingItemCodes(filing.items) ? [`${t("Items")} ${secFilingItemCodes(filing.items)}`] : []),
        ...(selected && filingPreviewTruncated(filing, selectedDocuments, previews)
          ? ["Preview truncated. Open the SEC filing for the complete documents and terms."] : []),
      ],
      detailBody,
    };
  });
}

/** `paneType` is set for the standalone pane and absent in the DES tab, whose header already names the security. */
function SecView({ width, height, focused, paneType }: { width: number; height: number; focused: boolean; paneType?: string }) {
  const { ticker } = usePaneTickerIdentity();
  const clockZone = useReaderClockZone();
  const language = useAppLanguage();
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const openDescription = useOpenDescription();
  const selectionKey = `selectedIdx:${ticker?.metadata.ticker ?? "none"}`;
  const [selectedIdx, setSelectedIdx] = useDebouncedPluginPaneState<number>(selectionKey, 0);
  // The open filing is what the pane shows, so it is pane state: it restores
  // on relaunch and a shared pane opens on the same document.
  const [openItemId, setOpenItemIdState] = useDebouncedPluginPaneState<string | null>(
    `openAccession:${ticker?.metadata.ticker ?? "none"}`,
    null,
  );
  const setOpenItemId = useCallback(
    (itemId: string | null) => setOpenItemIdState(itemId, { immediate: true }),
    [setOpenItemIdState],
  );
  const [formsSetting] = usePaneSettingValue("forms", "");
  const forms = useMemo(
    () => parseFormsSetting(typeof formsSetting === "string" ? formsSetting : ""),
    [formsSetting],
  );
  // A filing chosen in the command bar opens here once the pane is on its
  // ticker. The fund filings view (ETF) lists other forms, so it leaves it.
  // The link it was opened from goes to the browser if this list cannot show it.
  const focusLink = useRef<{ id: string; url: string } | null>(null);
  const focusFiling = useCallback((accessionNumber: string, link?: string) => {
    focusLink.current = link ? { id: accessionNumber, url: link } : null;
    setOpenItemId(accessionNumber);
  }, [setOpenItemId]);
  useSecFilingFocusRequest(forms ? null : ticker?.metadata.ticker, focusFiling);
  // A form list is the fund filings view (ETF), which US-listed funds open too. An equity listed abroad is looked up by
  // its company, which files with the SEC (Sanofi) or files nothing, as `filings` reads it.
  const eligibleTicker = forms ? mayBeUsEquityOrFundTicker(ticker) : mayBeSecEquityListing(ticker);
  const equityAbroad = !forms && eligibleTicker && ticker ? nonUsSecListingVenue(ticker.metadata.ticker, ticker.metadata.exchange) : null;
  // A fund listed abroad (3042.HK) gets what `ticker` says of it and its issuer's page, as `fn ETF` does.
  // By its key or suffix (3042:HKEX, 3042.HK), else the venue its metadata names (3042 on HKEX).
  const abroadVenue = forms && !eligibleTicker && ticker
    ? venueAbroad(ticker.metadata.ticker) ?? venueAbroad(publicTickerKey(ticker.metadata.ticker, ticker.metadata.exchange))
    : null;
  const abroadFinancials = useTickerFinancials(abroadVenue ? ticker?.metadata.ticker : null, abroadVenue ? ticker : null);
  const abroad = abroadVenue ? fundAbroadProfile(abroadFinancials) : null;
  const abroadPage = abroad?.page ?? null;
  // An equity listed abroad links the page its exchange publishes its announcements on (ASX's for NST.AX).
  const announcements = !forms && (!eligibleTicker || equityAbroad) && ticker
    ? listingAnnouncementsPage(ticker.metadata.ticker, ticker.metadata.exchange)
    : null;
  // The fund view (ETF) leads with the fund's facts, which load apart from its filings, so a filings wall or failure leaves them on screen.
  // A fund in Hong Kong asks too: its spot bitcoin and ether ETFs have their issuers' figures.
  const factsAbroad = hasFundFactsAbroad(abroadVenue);
  // Asked for by its listing's key, so a bare 3046 on HKEX is Hong Kong's, not a US ticker; DES asks by the same rule.
  const factsKey = forms ? fundFactsKey(ticker) : null;
  const fundFacts = useFundFacts(factsKey);
  const facts = fundFacts.data?.payload ?? null;
  // A note's terms link the pricing supplement they were read from.
  const factsUrl = facts?.covered ? facts.nav?.url ?? facts.expenseRatio?.url ?? facts.netAssets?.url ?? null : facts?.note?.filing.url ?? null;
  const instrument = instrumentFromTicker(ticker, ticker?.metadata.ticker ?? null);
  const filingsEntry = useSecFilingsQuery(
    instrument && eligibleTicker
      ? { instrument, count: SEC_FILING_FETCH_LIMIT }
      : null,
  );
  const issuerFilings = useResolvedEntryValue(filingsEntry) ?? NO_FILINGS;
  // The filter runs over every filing the service returned for the issuer,
  // the same list the unfiltered pane shows, not over a first page of it.
  // The fund view keeps the fund's own series out of its trust's filings.
  const formFilings = useMemo(
    () => (forms ? filterFilingsByForms(fundSeriesFilings(issuerFilings), forms) : issuerFilings),
    [forms, issuerFilings],
  );
  // The fund view (ETF) has its own groups; each view keeps its own choice.
  const groups = forms ? FUND_FORM_GROUPS : COMPANY_FORM_GROUPS;
  const local = ticker && !forms && eligibleTicker ? localFilingListing(ticker.metadata.ticker, ticker.metadata.exchange) : null;
  const localSymbol = local?.symbol;
  const localVenue = local?.exchange;
  const localForms = exchangeFilingForms(localVenue);
  const hasLocalForms = localForms.length > 0;
  const [storedGroup, setFormGroup] = usePluginPaneState<string>(forms ? "fundFormGroup" : "formGroup", ALL_FORMS);
  const localForm = localForms.find(form => form.value === storedGroup);
  const localKind = localForm?.kind;
  const presentations = localKind === PRESENTATIONS_FORM;
  const formGroup = localKind || groups.some((group) => group.value === storedGroup) ? storedGroup : ALL_FORMS;
  // A ticker can map to more than one filer (CIK); each can be listed alone.
  const issuers = useMemo(() => secFilingIssuers(formFilings), [formFilings]);
  const [storedIssuer, setIssuer] = usePluginPaneState<string>("issuerCik", ALL_FORMS);
  const issuerCik = issuers.some((issuer) => issuer.cik === storedIssuer) ? storedIssuer : ALL_FORMS;
  const scopedFilings = useMemo(() => {
    if (localKind) return NO_FILINGS;
    const grouped = filterFilingsByGroup(formFilings, groups, formGroup);
    return issuerCik === ALL_FORMS ? grouped : grouped.filter((filing) => filing.cik === issuerCik);
  }, [formFilings, formGroup, groups, issuerCik, localKind]);
  // A bank files a pricing supplement for each note it sells, hundreds a week, which bury its
  // reports; they stay out until asked for, counted among the filings the other filters keep.
  const [showSupplements, setShowSupplements] = usePluginPaneState<boolean>("pricingSupplements", false);
  // Read over the issuer's whole list, so a Form or Filer filter does not change which 424B3 are term sheets.
  const isSupplement = useMemo(() => pricingSupplementTest(issuerFilings), [issuerFilings]);
  const supplementCount = useMemo(() => scopedFilings.filter(isSupplement).length, [isSupplement, scopedFilings]);
  const filings = useMemo(
    () => (showSupplements || supplementCount === 0 ? scopedFilings : scopedFilings.filter((filing) => !isSupplement(filing))),
    [isSupplement, scopedFilings, showSupplements, supplementCount],
  );
  const host = useRendererHost();
  const readLocal = useCallback(() => apiClient.getCloudExchangeAnnouncements({
    symbol: localSymbol!,
    exchange: localVenue!,
    limit: localVenue === "HOSE" && !localKind
      ? RECENT_EXCHANGE_FILING_LIMIT : exchangeFilingHistoryLimit(localVenue, localKind),
    ...(localKind ? { kind: localKind } : {}),
  }), [localSymbol, localVenue, localKind]);
  const localFeed = useAsyncResource(localSymbol && localVenue ? readLocal : null);
  const [archiveSymbol, setArchiveSymbol] = useState<string | undefined>();
  const showLocalFilings = !!localKind || (formGroup === ALL_FORMS && issuerCik === ALL_FORMS);
  const hasOlderLocalFilings = showLocalFilings && localVenue === "HOSE" && localFeed.data !== null
    && (localFeed.data.total ?? 0) > localFeed.data.announcements.length;
  // HOSE's longer read can be slow. Keep the recent notices while it loads,
  // including when opening a saved link to an older filing.
  const openOlderFiling = openItemId?.startsWith("exchange:") &&
    !localFeed.data?.announcements.some(item => `exchange:${item.url}` === openItemId);
  const readOlderFilings = hasOlderLocalFilings && (archiveSymbol === localSymbol || openOlderFiling);
  useEffect(() => {
    if (hasOlderLocalFilings && openOlderFiling) setArchiveSymbol(localSymbol);
  }, [hasOlderLocalFilings, openOlderFiling, localSymbol]);
  const readArchive = useCallback(() => apiClient.getCloudExchangeAnnouncements({
    symbol: localSymbol!,
    exchange: localVenue!,
    limit: exchangeFilingHistoryLimit(localVenue),
  }), [localSymbol, localVenue]);
  const archiveFeed = useAsyncResource(readOlderFilings ? readArchive : null);
  const localData = archiveFeed.data ?? localFeed.data;
  const localLoading = localFeed.loading || archiveFeed.loading;
  const localError = archiveFeed.error ?? localFeed.error;
  const localRows = useMemo(() => {
    if (!localData || !showLocalFilings) return [];
    const rows = localFilingRows(localData, showSupplements);
    if (!archiveFeed.data?.stale || !localFeed.data) return rows;
    const recent = localFilingRows(localFeed.data, showSupplements);
    const known = new Set(recent.map(row => row.documentKey));
    return [...recent, ...rows.filter(row => !known.has(row.documentKey))];
  }, [localData, localFeed.data, archiveFeed.data, showLocalFilings, showSupplements]);

  const openLocal = localRows.find(row => `exchange:${row.url}` === openItemId);
  const [localSummaries, setLocalSummaries] = useState<
    Record<string, { loading: boolean; error: string | null; data: CloudDisclosureSummaryPayload | null }>
  >({});
  const requestedLocalSummariesRef = useRef<Set<string>>(new Set());
  const [localDocuments, setLocalDocuments] = useState<
    Record<string, DisclosureReaderDocumentState>
  >({});
  const requestedLocalDocumentsRef = useRef<Set<string>>(new Set());
  const openLocalUrl = openLocal?.url ?? null;
  const openLocalTitle = openLocal?.filing ?? null;
  const openLocalCompany = localData?.name ?? ticker?.metadata.name ?? null;

  // Load clean formatted full document text immediately on open so every
  // non-US exchange filing is readable right inside the app.
  useEffect(() => {
    if (!openLocalUrl || !localVenue || !localSymbol) return;
    if (requestedLocalDocumentsRef.current.has(openLocalUrl)) return;
    requestedLocalDocumentsRef.current.add(openLocalUrl);

    const controller = new AbortController();
    setLocalDocuments((prev) => ({
      ...prev,
      [openLocalUrl]: { loading: true, error: null, text: null, truncated: false },
    }));
    apiClient
      .getExternalCloudDisclosureDocument(
        {
          url: openLocalUrl,
          exchange: localVenue,
          symbol: localSymbol,
          title: openLocalTitle,
        },
        { signal: controller.signal },
      )
      .then((res: CloudDisclosureDocumentPayload) => {
        setLocalDocuments((prev) => ({
          ...prev,
          [openLocalUrl]: {
            loading: false,
            error: null,
            text: res.text,
            truncated: res.truncated,
            language: res.language,
          },
        }));
        if (res.summaryEn || res.translatedBodyEn) {
          setLocalSummaries((prev) => {
            const current = prev[openLocalUrl];
            if (current?.data?.summaryEn && current.data.translatedBodyEn) return prev;
            return {
              ...prev,
              [openLocalUrl]: {
                loading: current?.loading ?? false,
                error: null,
                data: {
                  titleEn: current?.data?.titleEn ?? res.titleEn ?? openLocalTitle ?? "",
                  category: current?.data?.category ?? "corporate_regulatory",
                  material: current?.data?.material ?? true,
                  routine: current?.data?.routine ?? false,
                  summaryStatus: res.summaryEn ? "ready" : (current?.data?.summaryStatus ?? "none"),
                  summaryEn: current?.data?.summaryEn ?? res.summaryEn,
                  summaryPoints: current?.data?.summaryPoints?.length
                    ? current.data.summaryPoints
                    : (res.summaryPoints ?? []),
                  translatedBodyEn:
                    current?.data?.translatedBodyEn ?? res.translatedBodyEn ?? null,
                  model: current?.data?.model ?? res.summaryModel,
                  cached: true,
                },
              },
            };
          });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          requestedLocalDocumentsRef.current.delete(openLocalUrl);
          return;
        }
        setLocalDocuments((prev) => ({
          ...prev,
          [openLocalUrl]: {
            loading: false,
            error: err instanceof Error ? err.message : "Failed to load document.",
            text: null,
            truncated: false,
          },
        }));
      });
    return () => controller.abort();
  }, [openLocalUrl, openLocalTitle, localVenue, localSymbol]);

  const cloudSession = useResearchCloudSession();
  useEffect(() => {
    requestedLocalSummariesRef.current.clear();
  }, [cloudSession.requestKey]);

  useEffect(() => {
    if (!openLocalUrl || !openLocalTitle || !localVenue || !localSymbol) return;
    if (!apiClient.isSignedIn()) {
      setLocalSummaries((prev) => ({
        ...prev,
        [openLocalUrl]: {
          loading: false,
          error: CLOUD_SESSION_REQUIRED,
          data: prev[openLocalUrl]?.data ?? null,
        },
      }));
      return;
    }
    if (requestedLocalSummariesRef.current.has(openLocalUrl)) return;
    requestedLocalSummariesRef.current.add(openLocalUrl);

    const controller = new AbortController();
    setLocalSummaries((prev) => ({
      ...prev,
      [openLocalUrl]: { loading: true, error: null, data: prev[openLocalUrl]?.data ?? null },
    }));
    apiClient
      .summarizeExternalCloudDisclosure(
        {
          exchange: localVenue,
          symbol: localSymbol,
          companyName: openLocalCompany,
          title: openLocalTitle,
          url: openLocalUrl,
        },
        { signal: controller.signal },
      )
      .then((data) => {
        setLocalSummaries((prev) => ({
          ...prev,
          [openLocalUrl]: {
            loading: false,
            error: data.summaryStatus === "ready" ? null : "Summary unavailable for this filing.",
            data,
          },
        }));
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          requestedLocalSummariesRef.current.delete(openLocalUrl);
          return;
        }
        setLocalSummaries((prev) => ({
          ...prev,
          [openLocalUrl]: {
            loading: false,
            error: err instanceof Error ? err.message : "Failed to summarize filing.",
            data: prev[openLocalUrl]?.data ?? null,
          },
        }));
      });
    return () => controller.abort();
  }, [openLocalUrl, openLocalTitle, openLocalCompany, localVenue, localSymbol, cloudSession.requestKey]);
  const timeline = useMemo(() => {
    const sec = filings.map(filing => ({ id: filing.accessionNumber, date: +new Date(filing.filingDate), filing }));
    if (!localRows.length) return sec;
    return [...sec, ...localRows.map(row => ({ id: `exchange:${row.url}`, date: Date.parse(row.filedAt), filing: null }))]
      .sort((a, b) => b.date - a.date);
  }, [filings, localRows]);
  const filterHistoryCapped = !!forms && issuerFilings.length >= SEC_FILING_FETCH_LIMIT;
  const [visibleCount, setVisibleCount] = useState(SEC_FILING_PAGE_SIZE);
  const visible = useMemo(() => timeline.slice(0, visibleCount), [timeline, visibleCount]);
  const visibleFilings = useMemo(() => visible.flatMap(item => item.filing ? [item.filing] : []), [visible]);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const loadMore = useTableLoadMore(
    scrollRef,
    visibleCount < timeline.length || (hasOlderLocalFilings && !readOlderFilings),
    () => {
      if (visibleCount < timeline.length) {
        setVisibleCount((current) => Math.min(timeline.length, current + SEC_FILING_PAGE_SIZE));
      } else {
        setArchiveSymbol(localSymbol);
        setVisibleCount((current) => current + SEC_FILING_PAGE_SIZE);
      }
    },
  );
  useEffect(() => {
    setVisibleCount(SEC_FILING_PAGE_SIZE);
  }, [ticker?.metadata.ticker, ticker?.metadata.exchange, formsSetting, formGroup, issuerCik, showSupplements]);
  const feedFailure = !localKind && filingsEntry?.error && filingsEntry.error.reasonCode !== "NO_DATA" ? filingsEntry.error.message : null;
  // The feed answered that it has nothing under the symbol (an empty list, or a 404 for a ticker the SEC's list no
  // longer has), as against failing to answer: an auth wall, a timeout or an outage keeps its own error state.
  const feedHasNone = !localKind && (filingsEntry?.error?.reasonCode === "NO_DATA" || filingsEntry?.error?.httpStatus === 404);
  // A listing that stopped trading with no quote (STPP, a retired note) with nothing on record is said so, with
  // when it last traded, as `quote` says it.
  const { ended, pending: endedPending } = useNoQuoteEnding(ticker, feedHasNone && issuerFilings.length === 0);
  const endedNote = ended && ticker ? `${noQuoteLastTradeNote(parsePublicTickerKey(ticker.metadata.ticker).symbol, ended)}.` : null;
  const loading = !localKind && (filingsEntry?.phase === "loading" || filingsEntry?.phase === "refreshing" || (feedHasNone && endedPending));
  // A restored or shared open filing can sit past the first page, or be gone
  // from the feed entirely; one opened from another pane can sit behind a
  // filter, or be another company's.
  const filtered = formGroup !== ALL_FORMS || issuerCik !== ALL_FORMS;
  const listSettled = !loading && !localLoading && !archiveFeed.error && filingsEntry?.phase !== "idle";
  useEffect(() => {
    if (!openItemId) return;
    const link = focusLink.current?.id === openItemId ? focusLink.current.url : null;
    const step = secFilingFocusStep(openItemId, {
      shown: timeline.map((item) => item.id),
      hiddenSupplements: showSupplements ? [] : scopedFilings.filter(isSupplement).map((filing) => filing.accessionNumber),
      listed: formFilings.map((filing) => filing.accessionNumber),
      filtered,
      settled: listSettled,
      link: !!link,
    });
    if (step === "supplements") setShowSupplements(true);
    else if (step === "filters") { setFormGroup(ALL_FORMS); setIssuer(ALL_FORMS); }
    else if (step === "browser" || step === "drop") {
      focusLink.current = null;
      setOpenItemId(null);
      if (link) host.openExternal(link).catch(logFailure("sec.pane", "Open filing link failed"));
    } else if (step === "show") {
      const index = timeline.findIndex(item => item.id === openItemId);
      if (index >= visibleCount) setVisibleCount(Math.ceil((index + 1) / SEC_FILING_PAGE_SIZE) * SEC_FILING_PAGE_SIZE);
    }
  }, [timeline, isSupplement, filtered, formFilings, host, listSettled, openItemId, scopedFilings, setFormGroup, setIssuer, setOpenItemId, setShowSupplements, showSupplements, visibleCount]);
  const error = endedNote ? null : feedFailure;
  // Hosted, the only filings source is Gloom Cloud, which needs an account.
  const authWall = !localLoading && !localRows.length && (!!localKind || formFilings.length === 0) && (isCloudSessionRequired(error) || isCloudSessionRequired(localError));

  const openFiling = openItemId
    ? filings.find((filing) => filing.accessionNumber === openItemId) ?? null
    : null;
  // An open Form 4 names the stories that report it, each opening in a pane: back from the filing to the news.
  const openInsiderAccession = openFiling && /^4(?:\/A)?$/i.test(openFiling.form.trim()) ? openFiling.accessionNumber : null;
  const openFilingStories = useFilingStories(openInsiderAccession);
  const { createPaneFromTemplate } = usePluginAppActions();
  const storyLinks = useMemo(() => (openInsiderAccession && openFilingStories.length > 0 ? {
    accession: openInsiderAccession,
    stories: openFilingStories,
    open: (story: FilingStory) => createPaneFromTemplate("news-story-pane", { arg: story.id, values: { title: story.headline } }),
  } : null), [createPaneFromTemplate, openFilingStories, openInsiderAccession]);
  const documentsEntry = useSecFilingDocuments(openFiling ?? null);
  const openDocuments = useResolvedEntryValue(documentsEntry) ?? [];
  const documentsError = documentsEntry?.error && documentsEntry.error.reasonCode !== "NO_DATA" ? documentsEntry.error.message : null;
  const loadingDocuments = !!openFiling && (
    documentsEntry?.phase === "idle"
    || documentsEntry?.phase === "loading"
    || documentsEntry?.phase === "refreshing"
  );

  // The open filing's content comes first. Insider forms say who traded only
  // in their text, so the ones around the cursor are read after it, one at a
  // time, for their rows; the rest of the list is never queued, which would
  // fire dozens of requests for rows nobody looks at. Read text is cached.
  const selectedFiling = visible[selectedIdx]?.filing;
  // The rows on screen, as a share of the list so it holds for terminal rows and desktop pixels alike.
  const [onScreen, setOnScreen] = useState({ first: 0, count: height });
  const trackScroll = useCallback(() => {
    loadMore();
    const box = scrollRef.current;
    if (!box?.viewport || !(box.scrollHeight > 0) || visible.length === 0) return;
    const first = Math.floor((box.scrollTop / box.scrollHeight) * visible.length);
    const count = Math.ceil((box.viewport.height / box.scrollHeight) * visible.length) + 1;
    setOnScreen((current) => (current.first === first && current.count === count ? current : { first, count }));
  }, [loadMore, visible.length]);
  const nearbyOwnership = useMemo(() => [
    ...(selectedFiling ? [selectedFiling] : []),
    ...visible.slice(onScreen.first, onScreen.first + Math.min(OWNERSHIP_ROWS_READ, onScreen.count)).flatMap(item => item.filing ? [item.filing] : []),
  ].map(rowSummaryTarget).filter((target): target is SecFilingItem => !!target), [onScreen, selectedFiling, visible]);
  const viewedTargets = useMemo(() => [
    ...(openFiling ? [openFiling] : []),
    ...buildInlineFilingContentTargets(openFiling, openDocuments),
  ], [openDocuments, openFiling]);
  const contentTargets = useMemo(() => [...viewedTargets, ...nearbyOwnership], [nearbyOwnership, viewedTargets]);
  const { contentCache, contentErrors, retry: retryContent, loadingKey } = useSecFilingContentCache({
    scopeKey: `${ticker?.metadata.ticker ?? "none"}:${ticker?.metadata.exchange ?? ""}:${eligibleTicker}`,
    targets: contentTargets,
  });
  const previews = useMemo(() => buildFilingContentPreviews(viewedTargets, contentCache), [viewedTargets, contentCache]);
  const loadingContent = !!openFiling && (!contentCache.has(openFiling.accessionNumber) || loadingKey === openFiling.accessionNumber);
  const activeContentError = [openFiling, ...buildInlineFilingContentTargets(openFiling, openDocuments)]
    .filter((target): target is SecFilingItem => !!target)
    .map((target) => contentErrors.get(target.accessionNumber)).find(Boolean);
  const detailError = openFiling ? documentsError ?? activeContentError ?? null : null;

  // The document list is the first of the two round trips behind a filing.
  // Warming it while the cursor rests on the row leaves only the content
  // fetch for Enter; the content itself stays on demand, as the note above
  // says, so a scroll through the list does not fire a request per filing.
  const prefetchDocuments = useCallback((item: { id: string }) => {
    const coordinator = getSharedMarketDataCoordinator();
    const filing = visibleFilings.find((candidate) => candidate.accessionNumber === item.id);
    if (!coordinator || !filing) return;
    if (coordinator.getSecDocumentsEntry(filing.accessionNumber).phase !== "idle") return;
    void coordinator.loadSecFilingDocuments(filing).catch(() => { /* Intentional ignore: the coordinator keeps a failed warm-up's error, which the filing shows when opened. */ });
  }, [visibleFilings]);

  const refresh = useCallback(() => {
    const coordinator = getSharedMarketDataCoordinator();
    if (!coordinator || !instrument || !eligibleTicker) return;
    // A failed request shows as the list's or the filing's error; anything else is logged.
    coordinator.loadSecFilings({ instrument, count: SEC_FILING_FETCH_LIMIT }, { forceRefresh: true })
      .catch(logFailure("sec.pane", "Refreshing filings failed"));
    if (openFiling && (documentsError || openDocuments.length === 0)) {
      coordinator.loadSecFilingDocuments(openFiling, { forceRefresh: true })
        .catch(logFailure("sec.pane", "Refreshing filing documents failed"));
    }
    void retryContent();
  }, [instrument, eligibleTicker, openFiling, documentsError, openDocuments.length, retryContent]);
  const reloadFacts = fundFacts.reload;
  useShortcut((event) => {
    if (!isPlainKey(event, "r")) return;
    refresh();
    if (localVenue) (readOlderFilings ? archiveFeed : localFeed).reload();
    if (forms && eligibleTicker) reloadFacts();
  }, { enabled: focused, scope: "sec" });
  // Signing in must retry the request the wall was shown for.
  const sessionKeyRef = useRef(cloudSession.requestKey);
  useEffect(() => {
    if (sessionKeyRef.current === cloudSession.requestKey) return;
    sessionKeyRef.current = cloudSession.requestKey;
    refresh();
  }, [cloudSession.requestKey, refresh]);

  const itemCount = visible.length;
  useEffect(() => {
    if (itemCount > 0 && selectedIdx >= itemCount) {
      setSelectedIdx(Math.max(0, itemCount - 1));
    }
  }, [selectedIdx, setSelectedIdx, itemCount]);

  // The pane's own ticker opens its description; a fund or equity both have one.
  const issuerTicker = useMemo(() => (ticker && paneType ? {
    symbol: ticker.metadata.ticker,
    open: () => openDescription(ticker.metadata.ticker, ticker.metadata.exchange || undefined),
  } : null), [openDescription, paneType, ticker]);
  const hints = useMemo<PaneHint[]>(() => (issuerTicker
    ? [{ id: "sec-description", key: "d", label: "es", words: "overview", title: tf("Open {ticker}", { ticker: issuerTicker.symbol }), onPress: issuerTicker.open }]
    : []), [issuerTicker, language]);
  // An open filing links to itself; otherwise the fund view cites who published its facts.
  const localizeAnnouncements = language === "zh-CN"
    && (announcements?.name === "CNINFO filings" || announcements?.name === "HKEXnews");
  const announcementSource = localizeAnnouncements && announcements.name === "CNINFO filings"
    ? tc("sec:", "CNINFO filings") : announcements?.name;
  const announcementLabel = localizeAnnouncements ? tc("sec:", "announcements") : "announcements";
  usePaneStatusLinkFooter({
    registrationId: "sec",
    focused,
    // A current report links its press release, where its figures are, when its index names one.
    url: openLocal ? openLocal.url : openFiling ? openFiling.pressReleaseUrl ?? openFiling.filingUrl
      : factsUrl ?? abroadPage ?? (localKind ? localData?.page : null) ?? announcements?.url,
    source: openLocal ? openLocal.source : openFiling ? openFiling.form : facts?.covered ? listNames(fundFactPublishers(facts)) : facts?.note ? facts.note.filing.form : announcementSource ?? null,
    label: openLocal ? "filing" : openFiling ? openFiling.pressReleaseUrl ? "press release" : "filing"
      : factsUrl ? "source" : abroadPage ? "issuer page" : announcements ? announcementLabel : "filing",
    // Rows read in the background for their insiders do not hold up the pane.
    loading: loading || localLoading || (!!openLocalUrl && Boolean(localDocuments[openLocalUrl]?.loading)) || loadingDocuments || (!!loadingKey && viewedTargets.some((target) => target.accessionNumber === loadingKey)),
    error: authWall ? null : error ?? detailError ?? localError,
    stale: (!!localKind || !!archiveFeed.data) && localData?.stale === true,
    hints,
    showOpenHint: !!openLocal || !!(openFiling ? openFiling.filingUrl : factsUrl ?? abroadPage ?? announcements),
  });

  // A foreign line's filings are its company's, read from the home line.
  useCompanyDataFooter(issuerFilings[0]?.companyFrom, !openFiling);
  usePaneNoticeFooter({
    registrationId: "sec:form-filter",
    notices: (localRows.length || localKind) && localData?.coverage ? [localData.coverage] : filterHistoryCapped
      ? [`Only the ${SEC_FILING_FETCH_LIMIT.toLocaleString("en-US")} most recent filings of this issuer were searched; older fund filings are not listed.`]
      : [],
    focused,
    enabled: !openFiling,
    title: localKind ? localForm?.label : "Fund filings",
  });

  const showSecFormGroups = forms || issuerFilings.length > 0 || !localVenue;
  const queryFilters = useMemo<QueryBarFilter[]>(() => [
    {
      id: "form",
      label: "Form",
      value: formGroup,
      defaultValue: ALL_FORMS,
      options: [
        { value: ALL_FORMS, label: forms ? t("All fund forms") : localVenue && !showSecFormGroups ? t("All filings") : t("All forms") },
        ...localForms.map(({ value, label }) => ({ value, label })),
        ...(showSecFormGroups ? groups.map((group) => ({ value: group.value, label: group.label })) : []),
      ],
      onChange: (value: string) => { setFormGroup(value); setSelectedIdx(0, { immediate: true }); setOpenItemId(null); },
    },
    ...(!localKind && issuers.length > 1 ? [{
      id: "issuer",
      label: "Filer",
      value: issuerCik,
      defaultValue: ALL_FORMS,
      options: [{ value: ALL_FORMS, label: t("All filers") }, ...issuers.map((issuer) => ({ value: issuer.cik, label: issuer.companyName ? registeredName(issuer.companyName) : `CIK ${issuer.cik}` }))],
      onChange: (value: string) => { setIssuer(value); setSelectedIdx(0, { immediate: true }); setOpenItemId(null); },
    }] : []),
    ...(supplementCount > 0 ? [{
      id: "pricingSupplements",
      kind: "toggle" as const,
      label: `Pricing supplements (${supplementCount.toLocaleString("en-US")})`,
      short: `Supplements (${supplementCount.toLocaleString("en-US")})`,
      value: showSupplements,
      defaultValue: false,
      onChange: (value: boolean) => { setShowSupplements(value); setSelectedIdx(0, { immediate: true }); setOpenItemId(null); },
    }] : []),
  ], [formGroup, forms, groups, issuerCik, issuers, language, localForms, localKind, setFormGroup, setIssuer, setOpenItemId, setSelectedIdx, setShowSupplements, showSupplements, supplementCount]);
  // The ticker and the filer once, beside the filters: every row is their filing.
  const issuerMeta = !localKind && issuers.length === 1 ? secIssuerLabel(issuers[0]!) : undefined;
  const queryBar = (
    <QueryBar
      width={width}
      filters={queryFilters}
      meta={issuerMeta}
      leading={issuerTicker
        ? <TickerBadgeList symbols={[issuerTicker.symbol]} width={displayWidth(issuerTicker.symbol) + 2} listed onOpen={issuerTicker.open} />
        : undefined}
    />
  );

  if (!ticker) {
    return <EmptyState title="No ticker selected." message="Select a ticker to view SEC filings." />;
  }
  if (abroadVenue) {
    // Its issuer's figures when the server has them (3046.HK), the issuer link otherwise; a first read is one muted line.
    if (factsAbroad && (facts?.covered || (fundFacts.loading && !facts))) {
      return (
        <Box flexDirection="column" width={width} overflow="hidden" {...(nativePaneChrome ? FILL_REST : { height })}>
          <FundFactsSummary symbol={ticker.metadata.ticker} width={width} facts={facts} loading={fundFacts.loading} error={null} />
        </Box>
      );
    }
    return <FundAbroadNotice profile={abroad} />;
  }
  if (!eligibleTicker) {
    // An equity listed abroad says where its announcements are, as `fn SEC` does; the footer opens the page.
    if (!forms && announcements) {
      const company = ticker.metadata.name?.trim() || ticker.metadata.ticker;
      return renderFilingNotice(`SEC filings are shown for US listings. ${company} publishes its announcements on ${announcements.name}.`);
    }
    return renderFilingNotice(forms ? "Fund filings are only shown for US-listed funds and equities." : "SEC filings are only shown for US equities.");
  }
  const factsSummary = forms
    ? <FundFactsSummary symbol={ticker.metadata.ticker} width={width} facts={facts} loading={fundFacts.loading} error={fundFacts.error} />
    : null;
  // On the desktop and the web the body takes what the bars leave by flex; the terminal counts rows.
  const fillRest = nativePaneChrome ? FILL_REST : { height };
  const withFacts = (body: ReactNode) => factsSummary
    ? (
      <Box flexDirection="column" width={width} overflow="hidden" {...fillRest}>
        {factsSummary}
        <Box flexDirection="column" {...FILL_REST}>{body}</Box>
      </Box>
    )
    : body;
  if (authWall) return withFacts(<SignInWall placement="sec-signin" action="view SEC filings" needsVerification={cloudSession.needsVerification} />);
  if (!hasLocalForms && (loading || localLoading) && filings.length === 0 && !localRows.length) return withFacts(<Spinner label="Loading SEC filings..." />);
  // The fund view keeps its facts and query bar over an empty or failed filings list, which says why in the table.
  const feedError = localError ?? error;
  if (!forms && !hasLocalForms && feedError && formFilings.length === 0 && !localRows.length) return <EmptyState title="Filings unavailable." message={feedError} />;
  if (endedNote && formFilings.length === 0 && !localRows.length) {
    return withFacts(<EmptyState title={tf("No SEC filings on record for {symbol}.", { symbol: displayTickerKey(ticker.metadata.ticker) })} message={endedNote} />);
  }
  if (!forms && !hasLocalForms && formFilings.length === 0 && !localRows.length) {
    // A company from abroad that files nothing with the SEC says so and links its exchange's announcements, as `filings` does.
    if (equityAbroad) {
      const listing = { symbol: parsePublicTickerKey(ticker.metadata.ticker).symbol, exchange: equityAbroad, name: ticker.metadata.name ?? null };
      return <NoSecReportsNotice notice={noSecReportsNotice(listing)} announcements={announcements} />;
    }
    return renderFilingNotice(tf("No recent SEC filings for {symbol}.", { symbol: displayTickerKey(ticker.metadata.ticker) }));
  }
  const symbol = ticker.metadata.ticker;
  const fundEmptyTitle = error ? t("SEC filings unavailable.") : tf("No fund filings for {symbol}.", { symbol: displayTickerKey(symbol) });
  // A trust (IBIT, GLD) files 10-Ks and 10-Qs, not fund forms.
  const fundEmptyHint = error ?? (issuerFilings.length > 0 ? tf("Its other filings: SEC {symbol}.", { symbol }) : undefined);
  if (forms && (facts?.covered || facts?.note) && formFilings.length === 0 && !error) {
    // A trust with facts (IBIT, GLD) files 10-Ks, not fund forms, and a note's issuer (VXX's bank) none:
    // the facts are the view, and one line says where its filings are.
    return (
      <Box flexDirection="column" width={width} overflow="hidden" {...fillRest}>
        {queryBar}
        {factsSummary}
        <FundViewNotice lines={[fundEmptyTitle, ...(fundEmptyHint ? [fundEmptyHint] : [])]} paddingTop={1} />
      </Box>
    );
  }

  const secItems = toFeedItems(
    colors,
    issuerTicker,
    issuers.length > 1 && issuerCik === ALL_FORMS,
    visibleFilings,
    openFiling?.accessionNumber,
    contentCache,
    loadingContent,
    openDocuments,
    loadingDocuments,
    documentsError,
    contentErrors,
    previews,
    storyLinks,
  );
  let items = secItems;
  let timed = false;
  let dateWidth = FILED_COLUMN.width;
  if (localRows.length) {
    const byId = new Map(secItems.map(item => [item.id, item]));
    for (const row of localRows) {
      const id = `exchange:${row.url}`;
      const summaryEntry = localSummaries[row.url];
      const summaryData = summaryEntry?.data;
      const docEntry = localDocuments[row.url] ?? null;
      const displayTitle = summaryData?.titleEn?.trim() || row.filing;
      const summaryState: DisclosureReaderSummaryState = {
        loading: Boolean(summaryEntry?.loading),
        error: summaryEntry?.error ?? null,
        summaryEn: summaryData?.summaryEn ?? null,
        summaryPoints: summaryData?.summaryPoints ?? [],
        translatedBodyEn: summaryData?.translatedBodyEn ?? null,
        model: summaryData?.model ?? null,
      };
      const detailBody = formatDisclosureReaderMarkdown({
        title: row.filing,
        titleEn: summaryData?.titleEn ?? null,
        language: docEntry?.language ?? null,
        summary: summaryState,
        document: docEntry,
      });
      const releaseLabel = formatExchangeReleaseDate(row.releasedAt);
      const hasTime = row.releasedAt.includes("T");
      const text = hasTime ? formatDayTime(row.releasedAt, clockZone) : releaseLabel;
      timed ||= hasTime;
      dateWidth = Math.max(dateWidth, displayWidth(text));
      byId.set(id, { id, title: displayTitle, timestamp: row.filedAt, timestampDisplay: { text, value: row.releasedAt }, eyebrow: row.source,
        detailTitle: displayTitle,
        detailFacts: [{ label: row.dateBasis === "catalogue" ? "Catalogue date" : "Released", value: releaseLabel },
          { label: "Document", value: row.source, link: { label: tc("sec:", "Open filing"), onOpen: () => host.openExternal(row.url).catch(logFailure("sec.pane", "Open exchange filing failed")) } }],
        detailMeta: [row.form, releaseLabel],
        detailBody,
        detailBodyFormat: "markdown",
      });
    }
    items = visible.map(item => byId.get(item.id)!);
  }
  return (
    <FeedDataTableStackView
      width={width}
      height={height}
      focused={focused}
      items={items}
      selectedIdx={selectedIdx}
      onSelect={setSelectedIdx}
      openItemId={openItemId}
      onOpenItemIdChange={setOpenItemId}
      prefetchDetail={prefetchDocuments}
      rootBefore={factsSummary ? <Box flexDirection="column" flexShrink={0}>{queryBar}{factsSummary}</Box> : queryBar}
      sourceLabel={localRows.length ? "Source / form" : "Form"}
      sharedSource={loading || localLoading || (hasOlderLocalFilings && !readOlderFilings) ? undefined : sharedFilingSource(localRows, filings.length)}
      titleLabel="Filing"
      timeColumn={localRows.length ? {
        ...FILED_COLUMN,
        label: "Date",
        width: dateWidth,
        readerClock: timed,
      } : FILED_COLUMN}
      emptyStateTitle={presentations
        ? localLoading ? "Loading presentations..."
          : localError || localData?.stale ? "Presentation archive unavailable or incomplete."
            : "No investor conference presentations in the past year."
        : hasLocalForms && (loading || localLoading) ? "Loading filings..."
        : hasLocalForms && feedError ? "Filings unavailable."
        : localKind === "ownership" ? emptyOwnershipArchive(localData?.stale)
        : localKind === "qa" ? "No institutional investor survey Q&A transcripts in the past year."
        : localKind === "results" ? localFeed.data?.stale
          ? "Results archive unavailable or incomplete."
          : "No results or presentations in the exchange archive."
        : forms && formFilings.length === 0 ? fundEmptyTitle
        : supplementCount > 0 && !showSupplements ? "Only pricing supplements."
        : formGroup === ALL_FORMS ? "No SEC filings." : "No filings of these forms."}
      emptyStateHint={hasLocalForms && feedError ? feedError
        : forms && formFilings.length === 0 ? fundEmptyHint
        : supplementCount > 0 && !showSupplements ? "Turn on Pricing supplements to list them." : undefined}
      scrollRef={scrollRef}
      onBodyScrollActivity={trackScroll}
    />
  );
}

export const secModule: PluginModule = {
  panes: [
    {
      id: "sec",
      name: "SEC",
      icon: "S",
      component: SecView,
      defaultPosition: "right",
      shareItem: { ticker: true },
      tickerFollower: true,
      defaultMode: "floating",
      defaultFloatingSize: { width: 100, height: 32 },
      tableExport: true,
    },
  ],

  paneTemplates: [
    {
      ...createTickerSurfacePaneTemplate({
        id: "sec-pane",
        paneId: "sec",
        label: "SEC",
        description: "SEC filings and covered exchange disclosures for the selected ticker.",
        keywords: ["sec", "filings", "10-k", "10-q", "8-k"],
        shortcut: "SEC",
        shortcutAliases: ["CF"],
        canCreate: (_context, options) => !options?.ticker || mayBeSecEquityListing(options.ticker),
      }),
      headless: secHeadless,
    },
    {
      ...createTickerSurfacePaneTemplate({
        id: "sec-etf-pane",
        paneId: "sec",
        label: "Fund Facts",
        description: "A US-listed fund's fee, NAV, premium or discount, net assets, sponsor, inception and index, a leveraged or inverse fund's daily objective, then the fund's own SEC filings: prospectus updates, shareholder reports, N-CEN and N-PORT. Hong Kong's spot bitcoin and ether ETFs get their issuers' figures; another fund listed abroad, its issuer's page.",
        keywords: ["etf", "fund", "expense ratio", "fee", "nav", "premium", "discount", "aum", "net assets", "n-1a", "485bpos", "497", "n-csr", "n-cen", "n-port", "prospectus",
          "leveraged", "inverse", "daily objective", "daily-reset", "decay", "bond fund", "duration", "dv01", "hedge ratio", "steepener",
          "hong kong etf", "hk etf"],
        shortcut: "ETF",
        viewKey: "etf",
        canCreate: (_context, options) => !options?.ticker || mayBeFundViewTicker(options.ticker),
        settings: () => ({ forms: ETF_FORMS_SETTING }),
      }),
      headless: fundHeadless,
    },
  ],

  caches: [fundFactsCache],
  setup(ctx) {
    ctx.registerCommandBarSearchProvider(createSecFilingSearchProvider(ctx));
    ctx.registerTickerResearchTab({
      id: "sec",
      // Not "Filings": the group it opens is named that (FORMER_VIEW_NAMES keeps "SEC").
      name: "All Filings",
      order: 45,
      component: SecView,
      instruments: ["equity"],
      // US equities, equities abroad (Sanofi files 6-Ks), and every listing whose exchange filings Gloom covers.
      isVisible: ({ ticker }) => showsAllFilings(ticker),
    });
  },
  dispose() {
    resetSecFilingFocusRequests();
  },
};

/** A link under its label, as the CLI prints it ("Issuer page: ..."). */
function LabelledLink({ label, url, text }: { label: string; url: string; text: string }) {
  const colors = useThemeColors();
  return (
    <Box flexDirection="row">
      <Text flexShrink={0} fg={colors.textDim}>{`${t(label)}: `}</Text>
      <ExternalLinkText url={url} label={text} />
    </Box>
  );
}

/**
 * SEC for a company listed abroad that files nothing with the SEC (8058:JPX):
 * what `filings` prints, and the page its exchange publishes its announcements
 * on as a link the pane menu lists too. The footer's `o` opens it.
 */
function NoSecReportsNotice({ notice, announcements }: { notice: string; announcements: ExchangeAnnouncementsPage | null }) {
  const links = announcements
    ? (
      <PaneLinkMenu>
        <LabelledLink label={announcements.name} url={announcements.url} text={new URL(announcements.url).hostname.replace(/^www\./, "")} />
      </PaneLinkMenu>
    )
    : undefined;
  return <EmptyState title={notice} actions={links} />;
}

/**
 * ETF for a fund listed abroad (3042.HK): what `fn ETF` prints of it, its
 * name, its page at its issuer and where its description is from, the last
 * two as links the pane menu lists too. The footer's `o` opens the issuer page.
 */
function FundAbroadNotice({ profile }: { profile: FundAbroadProfile | null }) {
  const page = profile?.page;
  const source = profile?.descriptionSource;
  const links = page || source
    ? (
      <PaneLinkMenu>
        <Box flexDirection="column">
          {page && <LabelledLink label="Issuer page" url={page} text={new URL(page).hostname.replace(/^www\./, "")} />}
          {source && <LabelledLink label="Description from" url={source.url} text={source.publisher} />}
        </Box>
      </PaneLinkMenu>
    )
    : undefined;
  return <EmptyState title={US_FUND_FACTS_ONLY} message={profile?.name} actions={links} />;
}
