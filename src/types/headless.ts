import type { AppConfig } from "./config";
import type { DataProvider } from "./data-provider";
import type { CapabilityInvoker } from "../capabilities/types";

type GloomApiClientInstance = typeof import("../api-client").apiClient;

/** Public methods of the shared cloud client, expressed structurally for alternate executors. */
export type HeadlessPaneApiClient = Pick<GloomApiClientInstance, keyof GloomApiClientInstance>;

export type HeadlessPaneShape = "rows" | "bundle" | "series" | "snapshot";
export type HeadlessPaneArgumentKind =
  | "none"
  | "ticker"
  | "tickers"
  | "symbol-list"
  | "free-text";
export type HeadlessPaneOptionType = "enum" | "integer" | "string" | "boolean";
export type HeadlessPaneOptionValues = Record<string, string | number | boolean>;

export interface HeadlessPaneArgumentDef {
  kind: HeadlessPaneArgumentKind;
  placeholder?: string;
  description?: string;
  optional?: boolean;
  /** Minimum item count for ticker and symbol list arguments. */
  minimum?: number;
  /** Maximum item count for ticker and symbol list arguments. */
  maximum?: number;
  /** Example arguments printed in the catalog when the placeholder alone is not self-evident (e.g., `GAS`, `EUA`). */
  examples?: readonly string[];
}

/** A list the catalog prints under a function's options, such as the sector names a screen's criteria match. */
export interface HeadlessPaneReference {
  title: string;
  items: readonly string[];
}

export interface HeadlessPaneOptionValue {
  value: string;
  label?: string;
  aliases?: string[];
}


/** Declarative option schema shared by headless panes and the pane function CLI. */
export interface HeadlessPaneOptionDef {
  key: string;
  description: string;
  type: HeadlessPaneOptionType;
  aliases?: string[];
  values?: HeadlessPaneOptionValue[];
  showValueAliases?: boolean;
  defaultValue?: string | number | boolean;
  minimum?: number;
  maximum?: number;
  settingKey?: string;
  pluginState?: {
    pluginId: string;
    key?: string;
  };
  /** Marks an option read only by text reports (e.g., `--limit`); `shot` refuses it using `reportOnly`. */
  shot?: { reportOnly: string };
  /** Options mutually exclusive with this one (e.g., `--from` replaces `--range`); passing both is rejected. */
  replaces?: readonly string[];
  /** Catalog placeholder for the flag value (e.g., `--expiration <date|unix>`); defaults to `type`. */
  placeholder?: string;
  /** Number of space-separated words per value (e.g., `2` for `--fx-shift TRY -20`; comma or repeat starts next item). Defaults to 1. */
  valueWords?: number;
  /** Comma-separated list option (`--metric a,b`); repeating the flag appends items. */
  list?: boolean;
  /** Primary catalog usage example (e.g., `--expiration 2028-01-21`). */
  example?: string;
  /** Additional catalog usage examples showing alternate value forms. */
  examples?: readonly string[];
  /** Runs the catalog example without the function's optional positional argument. */
  exampleWithoutArgument?: boolean;
  /** Custom validator/normalizer overriding the built-in type check; throws an Error on invalid input. */
  normalize?(value: string): string | number | boolean;
  /** Optional targeted error hint for common unsupported values (e.g., `1s` interval); returns null otherwise. */
  invalidValueHint?(value: string, argument: string | null): string | null;
}

export interface HeadlessPaneLoadArgs {
  rawArgument: string;
  argument: string | string[] | null;
  symbols: string[];
  options: HeadlessPaneOptionValues;
}

export interface HeadlessPaneContext {
  marketData: DataProvider;
  apiClient: HeadlessPaneApiClient;
  config: AppConfig;
  signal: AbortSignal;
  /** The caller asked for fresh data (`--refresh`) instead of cached copies. */
  refresh?: boolean;
  /** Effective instance settings, after template creation and option normalization. */
  settings?: Record<string, unknown>;
  capabilities?: CapabilityInvoker;
  /** The catalog's name for the series charted as an expression (`FRED:DFII10`); undefined for one it does not list. */
  catalogSeriesName?: (expression: string) => string | undefined;
  /** The catalog series a bare word is an alias of (`hashrate` is CAP:bitcoin:hashrate); undefined for any other word. */
  catalogSeriesNamed?: (word: string) => { expression: string; name: string } | undefined;
  /** Locally registered broker adapters. Reports may read account data; they never submit orders. */
  resolveBroker?: (brokerType: string) => import("./broker").BrokerAdapter | null;
  /** Read one local portfolio without passing holdings through a remote endpoint. */
  resolvePortfolio?: (id: string) => Promise<{
    portfolio: import("./ticker").Portfolio;
    tickers: import("./ticker").TickerRecord[];
    /** The broker account the portfolio was last synced with, as saved on this device. */
    account?: import("./trading").BrokerAccount | null;
  } | null>;
  /** Read locally remembered watchlist membership. */
  resolveWatchlist?: (id: string) => Promise<import("./ticker").TickerRecord[] | null>;
  /** Resolve locally remembered exchange identities without coupling plugins to storage. */
  resolveInstrument?: (symbol: string) => Promise<{ symbol: string; exchange?: string }>;
  /**
   * Resolves a bare symbol using `quote` semantics, throwing disambiguation errors when multiple
   * issuers share the code (`argumentWith` formats retry commands). Returns null if unknown.
   */
  resolveListing?: (symbol: string, argumentWith: (key: string) => string) => Promise<{ symbol: string; exchange?: string; name?: string; coinNote?: string;
    /** Merger/rename notice (e.g., "GOGL was Golden Ocean Group until 2025, now Cmb.Tech: CMBT"). */
    successorNote?: string;
    /** Alias resolution notice (e.g., `Read "NDX" as ^NDX:NIM (NASDAQ-100).`). */
    readAs?: string;
    /** Related index/future notes when a security owns the code. */
    ownedNotes?: string[];
    /** Rejection error when the input is not a valid ticker, skipping downstream fetches. */
    notATicker?: Error } | null>;
  /** Reads local device-only plugin state (`ctx.resume`, never synced), or null. */
  readDeviceState?: <T = unknown>(pluginId: string, key: string) => T | null;
  /** Reads persisted plugin state (`ctx.persistence.getState`) and its timestamp for offline reports, or null. */
  readSavedState?: <T = unknown>(pluginId: string, key: string, schemaVersion?: number) => { value: T; savedAt: number } | null;
}

export type HeadlessPaneRow = Record<string, unknown>;

export interface HeadlessPaneColumn {
  key: string;
  header: string;
  /** Print `header` as written, a field name such as `source`, where reports would otherwise title-case it. */
  literalHeader?: boolean;
  /** Header used in text reports (printed verbatim) while CSV keeps `header`. */
  textHeader?: string;
  /**
   * A column of times on the reader's clock: text reports head it with this and the reader's zone (`Low SGT`), its
   * `textFormat` printing the times there; CSV and NDJSON keep `header` and the UTC instants of `format`.
   */
  clockHeader?: string;
  /** Row value holding the instant behind a `clockHeader` column when `row[key]` is not the timestamp (e.g. price + print time). */
  clockInstant?: (row: HeadlessPaneRow) => unknown;
  align?: "left" | "right" | "center";
  width?: number;
  /** Narrow text tables wrap by default; `false` keeps one line, `true` truncates down to `minWidth`. */
  shrink?: boolean;
  /** Minimum column width when wrapping or truncating in narrow text tables. */
  minWidth?: number;
  /** Order in which columns move under rows when narrow (higher moves sooner, then wide text, then rightmost; first stays). */
  stackPriority?: number;
  /** Max rows printing this column once stacked (`0` omits it in narrow tables); plain output prints all rows. */
  stackRows?: number;
  /** Omits the column from text tables narrower than this width; plain/piped/export output keeps it. */
  minTableWidth?: number;
  /** Dropped rightmost-first in narrow text tables before stacking any column; exports keep it. */
  optional?: boolean;
  /** Higher values are dropped first among optional columns. */
  dropPriority?: number;
  description?: string;
  format?: (value: unknown, row: HeadlessPaneRow) => string;
  /** Text-only formatter (e.g., adding a unit word); CSV and NDJSON keep `format`. */
  textFormat?: (value: unknown, row: HeadlessPaneRow) => string;
  /** Row field holding the unit for mixed-unit numeric columns; exports put shared units in the header or a `<header> unit` column (or `currency_or_unit` if matching `rowUnitKey`). */
  unitKey?: string;
  /** Forces an explicit `<header> unit` export column with `unitKey`; `"last"` appends it after `exportLast` columns for backwards compatibility. */
  unitColumn?: boolean | "last";
  /** Exports numeric values rounded to `format`'s displayed precision in CSV/NDJSON; JSON keeps raw precision. */
  exportAsShown?: boolean;
  /** Appends newly added columns after fixed columns and `retrieved_at` in CSV/NDJSON so existing column positions stay stable. */
  exportLast?: boolean;
  /** Prints non-empty values on separate lines below each row in text output (`"line"` truncates to one line); exports keep it as a column. */
  underRow?: boolean | "line";
  /** Omits the column in text reports when every row is blank/MISSING_VALUE; plain output and exports keep it. */
  omitWhenEmpty?: boolean;
  /** Omits the column in text reports when 2+ rows render identical text; plain output and exports keep it. */
  omitWhenSame?: boolean;
}

export interface HeadlessPaneEntry {
  key?: string;
  label: string;
  value: unknown;
  /** Human-readable form used by text output while JSON retains `value`. */
  formatted?: string;
  /** Unit of numeric `value`; exports write full precision with this unit instead of parsing `formatted`. */
  unit?: string;
  /** Unit written to `currency_or_unit` when exporting `formatted` (e.g., `pct`) without rescaling raw JSON `value`. */
  exportUnit?: string;
  /** Per-entry overrides for `exportDated` reports; `null` leaves `released`/`asOf` blank instead of inheriting section values. */
  period?: string | null;
  released?: string | null;
  asOf?: string | null;
}

/**
 * Report freshness status (`docs/usage.md#how-current-a-report-is`): `live` (real-time), `delayed`
 * (held back by `delayMinutes`), `stale` (past allowed age), `not-a-feed` (filings/fundamentals/calendars/local), `unreported` (unknown).
 */
export type HeadlessFreshnessStatus = "live" | "delayed" | "stale" | "not-a-feed" | "unreported";

/** Report provenance and freshness overrides; unset fields are inferred from row/series timestamps and quotes. */
export interface HeadlessPaneFreshness {
  /** Reader-facing source ("SEC EDGAR", "Gloom Cloud", "Local data"); never internal provider IDs. `null` omits source. */
  source?: string | null;
  /** Data publisher as stated by the source (e.g., FRED series source, DTCC). */
  publisher?: string;
  /** Publisher release timestamp when stated by the source. */
  publishedAt?: string | number | Date | null;
  fredUpdatedAt?: string;
  /** Newest observation (`YYYY-MM-DD` renders date-only). */
  asOf?: string | number | Date | null;
  /** Oldest observation (shown when much older than `asOf`); `null` for histories. */
  oldest?: string | number | Date | null;
  /** Shows `oldest` whenever it falls on an earlier calendar day than `asOf` (e.g., multi-series charts). */
  oldestAnyDay?: boolean;
  /** Custom row field holding observation timestamps, overriding default timestamp fields and metadata. */
  observedKey?: string;
  status?: HeadlessFreshnessStatus;
  /** Feed delay in minutes. */
  delayMinutes?: number;
  /** Short label for `not-a-feed` data (e.g., "filed data", "monthly release", "your inputs"). */
  basis?: string;
  /** Local app/user state with no market feed: omits screenshot footer status line while `fn` still cites `source`/`basis`. */
  local?: boolean;
  /** Publication cadence for period-start dates so reports format month/quarter/year instead of the 1st of the month. */
  periodicity?: "monthly" | "quarterly" | "semiannual" | "annual";
  /** Publication cadence for `oldest` when it differs from `asOf` (e.g., monthly series beside daily closes). */
  oldestPeriodicity?: "monthly" | "quarterly" | "semiannual" | "annual" | null;
  /** Release date/time for period-dated figures; displayed alongside the period while staleness tracks the period. */
  releasedOn?: string | number | Date | null;
  /** In-progress weekly/monthly bar dated by its latest covered day rather than period start. */
  periodToDate?: { period: "week" | "month"; through?: string | null };
  /** Marks the newest observation stale once older than this many minutes. */
  maxAgeMinutes?: number;
  /** Ignores row/metadata `stale` flags and judges staleness solely from schedule/cadence. */
  ignoreStaleFlags?: boolean;
  /** Underlying quote/source rows used for timestamps, delay, staleness, and sessions when displayed rows are derived (e.g., FX crosses). */
  observations?: readonly HeadlessPaneRow[];
  /** `daily`: one observation per trading day, stale after >1 completed session lag. */
  cadence?: "daily";
  /** Exchange calendar used for `daily` cadence instead of US sessions. */
  cadenceExchange?: string;
  /** Market prefix for date-only `asOf` (e.g., `US` -> `US trading day Fri 9 Oct 2026`). */
  tradingDayMarket?: string;
  /** Session-scoped market list (e.g., movers/scans): once closed, dates the session/part and next reopen rather than fetch time. */
  sessionList?: { exchange: string; session?: string; part?: "pre-market" | "after-hours" };
  /** Marks stale once this next-scheduled-release timestamp has passed by a day. */
  nextExpectedAt?: string | number | Date | null;
  /** Non-quote lagged dataset (transits, jobs, grid queues): screenshots cite source, observation date, and day lag rather than market session. */
  dataset?: boolean;
  /** Price-bar history whose screenshots date from the listing's live/delayed quote. */
  prices?: boolean;
  /** Label for a dataset's newest ISO date across `fn`, pane footer, and screenshots (e.g., `last trade`). */
  observation?: string;
  /** Per-venue newest timestamps for multi-venue polled boards; also reports oldest lag. */
  sources?: Array<{ source: string; asOf: string | number | Date }>;
  /** Appends `oldest X min` for single-source boards polled row by row. */
  oldestAge?: boolean;
  /** Reports newest timestamp and oldest lag without a `live`/`delayed` status word (for scheduled snapshots); explicit status/feed still prints. */
  ageOnly?: boolean;
  /** Lists each venue's session in the status line for multi-market quote tables. */
  datesEachVenue?: boolean;
  /** Cites `oldest` in exports whenever rows have different timestamps, even within the same day. */
  citeOldest?: boolean;
  /** Prefix before `asOf` so the timestamp is not mistaken for fetch time (e.g., `newest story`). */
  asOfLabel?: string;
  /** Bar duration in minutes for intraday bars so the status line prints the bar span (`15:00-16:00 UTC`) instead of only its open. */
  barMinutes?: number;
  /** Session coverage for a bar that reaches the regular close, if the market has one. */
  barSession?: "regular" | "extended" | "unreported";
  /** Exchange calendar for `barSession` when different from `cadenceExchange` (e.g., SNP closes with NYSE). */
  barSessionVenue?: string;
  /** Appends retrieval time after `asOf` (e.g., `newest filing ... · retrieved ...`). */
  retrievedToo?: boolean;
  /** Upstream fetch timestamp (ISO) when the server caches the data; ignored if in the future. */
  retrievedAt?: string;
  /** Short clarifying suffix after status (e.g., `funding = current estimate, pays 08:00 UTC`). */
  note?: string;
  /** Shorter fallbacks for `note` (longest first) when a narrow capture status line cannot fit `note`. */
  noteVariants?: string[];
  /** Publication/release schedule shown right after `asOf`. */
  schedule?: string;
  /** Shorter fallbacks for `schedule` (longest first) for narrow status lines, dropping `basis` first. */
  scheduleVariants?: string[];
}

interface HeadlessPaneResultBase {
  /** False when usable output does not fully cover the requested inputs/depth. */
  complete?: boolean;
  /** Resolved inputs, including implicit peers or symbols parsed from an expression. */
  symbols?: string[];
  /** Missing inputs must remain visible even when other inputs returned rows. */
  unavailableSymbols?: string[];
  /** Failures: a source that did not answer, or a value that could not be computed. */
  errors?: string[];
  /** Short detail for `complete: false` status/`# incomplete` lines when counts or `unavailableSymbols` do not explain the gap. */
  incompleteDetail?: string;
  /** Non-fatal one-sentence caveats about loaded data; does not fail the report. */
  notes?: string[];
  /** Text-formatted overrides parallel to `notes`; JSON/CSV/NDJSON keep `notes`. */
  textNotes?: string[];
  /** Fallback/substitution warnings printed to stderr and listed under JSON `warnings`. */
  warnings?: string[];
  /** Explicit primary failure: `fn` emits `ok: false` and exits non-zero even when input or skeleton rows are shown. */
  failed?: boolean;
  metadata?: Record<string, unknown>;
  /** Text-formatted overrides parallel to `metadata.notices`; JSON and exports keep `metadata.notices`. */
  textNotices?: string[];
  /** Options inferred from inputs rather than explicit flags, shown in report `options`. */
  appliedOptions?: HeadlessPaneOptionValues;
  /** Load-specific freshness overrides taking precedence over the definition's `freshness`. */
  freshness?: HeadlessPaneFreshness;
}

/** Additional table appended only to `--csv` and `--ndjson` exports. */
export interface HeadlessExportTable {
  title: string;
  columns: HeadlessPaneColumn[];
  rows: HeadlessPaneRow[];
  unit?: string;
  interval?: string;
}

export interface HeadlessRowsResult extends HeadlessPaneResultBase {
  columns?: HeadlessPaneColumn[];
  /** Compact column set for text reports while CSV/NDJSON/JSON keep `columns`. */
  textColumns?: HeadlessPaneColumn[];
  rows: HeadlessPaneRow[];
  /** Text-only rows paired with `textColumns` (e.g., summary + lot lines); exports/JSON keep `rows`. */
  textRows?: HeadlessPaneRow[];
  /** Replace full-report text rows and sections with the selected records when a row window is requested. */
  textRowsUseRecordsWhenWindowed?: boolean;
  /** Custom message when `rows` is empty (replaces "No data."). */
  empty?: string;
  /** Extra bundle sections printed under text rows (omitted from exports; JSON keeps in `metadata`). */
  textSections?: HeadlessBundleSection[];
  /** Row field names supplying per-row `currency_or_unit`, `symbol_or_series`, and `as_of` in exports. */
  rowUnitKey?: string;
  rowSymbolKey?: string;
  rowAsOfKey?: string;
  /** Per-record caveat appended to CSV `export_notes` only. */
  rowNote?: (row: HeadlessPaneRow) => string | undefined;
  /** Uniform `interval` value for all exported rows. */
  interval?: string;
  /** Uniform `currency_or_unit` value for all exported rows. */
  unit?: string;
  /** Extra tables appended only in `--csv` and `--ndjson` exports. */
  exportTables?: HeadlessExportTable[];
}

export type HeadlessBundleSection =
  | {
    title: string;
    /** Verbose heading for text reports (e.g., with scale); JSON/CSV/NDJSON keep `title`. */
    textTitle?: string;
    columns?: HeadlessPaneColumn[];
    rows: HeadlessPaneRow[];
    /** Custom empty-section message (replaces "No data."). */
    empty?: string;
    /** Compact terminal columns for text output; CSV/NDJSON/JSON keep `columns` and `rows`. */
    textColumns?: HeadlessPaneColumn[];
    /** Text-only rows paired with `textColumns`; defaults to `rows`. */
    textRows?: HeadlessPaneRow[];
    /** Default text-only preview; replaced by explicit row windows. */
    textPreview?: { title: string; limit: number };
    /** Uniform `currency_or_unit` for exported rows. */
    unit?: string;
    /** Row field supplying per-row `currency_or_unit` (overrides `unit`). */
    rowUnitKey?: string;
    /** Row field supplying per-row `symbol_or_series`. */
    rowSymbolKey?: string;
    /** Row field supplying per-row `as_of`. */
    rowAsOfKey?: string;
    /** Uniform `interval` for exported rows. */
    interval?: string;
    /** Row field supplying per-row `interval`. */
    rowIntervalKey?: string;
    /** Row field supplying per-row `source` in exports (overrides report-level source). */
    rowSourceKey?: string;
    appendedColumns?: number;
    /** Uniform `symbol_or_series` when different from the report's primary symbol. */
    symbol?: string;
    /** Uniform `as_of` when different from the report's newest timestamp. */
    asOf?: string;
    /** Pro-gated section: omitted when empty in text reports (consolidated into one Pro line); JSON retains `locked`. */
    locked?: boolean;
    entries?: never;
    textEntries?: never;
    period?: never;
    released?: never;
  }
  | {
    title: string;
    entries: HeadlessPaneEntry[];
    source?: string;
    /** Condensed lines for text output while CSV/NDJSON/JSON keep full `entries`. */
    textEntries?: HeadlessPaneEntry[];
    /** Uniform `symbol_or_series` for exported lines. */
    symbol?: string;
    /** Uniform `as_of` for exported lines; `null` leaves `as_of` blank. */
    asOf?: string | null;
    /** Section-level `period` and `released` for `exportDated` reports. */
    period?: string;
    released?: string;
    textTitle?: never;
    columns?: never;
    rows?: never;
    textColumns?: never;
    textRows?: never;
    unit?: string;
    rowUnitKey?: never;
    interval?: string;
    rowIntervalKey?: never;
    rowSourceKey?: never;
    locked?: never;
  };

export interface HeadlessBundleResult extends HeadlessPaneResultBase {
  sections: HeadlessBundleSection[];
  /** Unified empty message when no section has rows (replaces per-section `empty`). */
  empty?: string;
}

export interface HeadlessSeriesPoint extends HeadlessPaneRow {
  date: string | number | Date;
  availableAt?: string | number | Date;
  barStart?: string | number | Date;
  nativeAmount?: { value: number; currency: string };
  value?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  close?: number | null;
  volume?: number | null;
  /** A continuous future's bar (CL=F): the contract it is of (CLZ26). */
  contract?: string | null;
  /** The contract differs from the point before's, the one before the window included: the series rolled on this point. */
  roll?: boolean;
  /** The point is a session still forming, not a close. */
  partial?: boolean;
  /** A formula of futures: each leg's contract and price on this point, in `formulaLegs` order. */
  legs?: ReadonlyArray<{ contract: string | null; price: number }>;
}

export interface HeadlessSeries {
  id: string;
  label: string;
  /** The company or security a security's series is of (Apple Inc.), from its quote. */
  name?: string;
  /** Explicit unit of the point values; report formatting does not rescale them. */
  unit?: string;
  unitGroup?: string;
  /** The symbol or series ID the series was asked for as (`USDZAR=X`, `DEXSFUS`), which exports name each row by. */
  symbol?: string;
  /** The bar interval or observation frequency the points are at (`1d`, `1mo`, `daily`), as served, not as asked. */
  interval?: string;
  /** Decimal places the text report prints the latest value to (a correlation to 3); JSON and CSV keep every digit. */
  textDecimals?: number;
  /** The text report prints the latest value as the tables print an amount (63.33B), for a company's reported total; JSON and CSV keep every digit. */
  textCompact?: boolean;
  /** Each point's `value` is its bar's close: `--csv` and `--ndjson` write Close alone, JSON keeps both. */
  valueIsClose?: boolean;
  /** The series' current value is not meaningful: the report prints N/M dated by the period, and why. */
  notMeaningful?: { reason: string; asOf: string };
  /** Observation date (`YYYY-MM-DD`) of the latest value when its point is dated by period start (e.g., partial monthly bar). */
  latestDate?: string;
  /** Epoch ms of the last print observed inside a still-forming intraday bar. */
  latestPrintAt?: number;
  /** Latest yield bar's move from the previous session's close. */
  latestChangeBasisPoints?: number;
  /** Full-series latest point and observation count preserved when `--limit`/`--tail` truncates text output (omitted in JSON). */
  textWhole?: { latest: HeadlessSeriesPoint | null; observations: number };
  /** Component legs for a futures formula (`RB=F`), naming exported contract columns for `legs`. */
  formulaLegs?: readonly string[];
  /** Trailing 7d/28d/YoY averages printed beside the latest value in text reports. */
  trailing?: HeadlessSeriesTrailing;
  points: HeadlessSeriesPoint[];
}

/** Daily means over the 7 and 28 days to a series' latest day, and the same 28 days a year before. */
export interface HeadlessSeriesTrailing {
  avg7: number | null;
  avg28: number | null;
  /** The mean over the 28 days that ended one year before the latest day. */
  yearAgoAvg28: number | null;
  /** The days `yearAgoAvg28` is the mean of, YYYY-MM-DD; null when there is no such mean. */
  yearAgoWindow: { start: string; end: string } | null;
  /** `avg28` against `yearAgoAvg28`, in percent. */
  changeVsYearAgoPct: number | null;
}

export interface HeadlessSeriesResult extends HeadlessPaneResultBase {
  series: HeadlessSeries[];
  stats?: Record<string, unknown> | HeadlessPaneEntry[];
  exportSeriesLatest?: boolean;
}

export interface HeadlessSnapshotResult extends HeadlessPaneResultBase {
  asOf: string | number | Date;
  items: HeadlessPaneRow[];
  /** What the report says when `items` is empty, in place of "No data.": why there are none. */
  empty?: string;
}

export interface HeadlessPaneResultByShape {
  rows: HeadlessRowsResult;
  bundle: HeadlessBundleResult;
  series: HeadlessSeriesResult;
  snapshot: HeadlessSnapshotResult;
}

export interface HeadlessPaneDefinition<Shape extends HeadlessPaneShape = HeadlessPaneShape> {
  shape: Shape;
  /** New portable CSV columns that follow even the existing export_notes column. */
  csvTrailingColumns?: readonly string[];
  /** Optional discovery information; executors derive the rest from the definition. */
  discovery?: {
    id?: string;
    aliases?: string[];
    /** Informal terms (e.g., `IVOL`, `IV`) that suggest this function in `fn`/`catalog` without opening it directly. */
    suggestFor?: string[];
    /** Shorthand words that directly invoke this function with preset argument/options (explicit flags override). */
    opens?: ReadonlyArray<{
      words: readonly string[];
      argument: string;
      options?: Readonly<Record<string, string>>;
      /** Named view preferred on exact match; words are not loose search keywords. */
      label?: string;
      /** Only match when the caller also supplied a ticker/argument (`fn cash MLYS`, leaving bare `fn cash` untouched). */
      requiresArg?: boolean;
    }>;
    intents?: string[];
    dataRequirements?: string[];
    limitations?: string[];
    /** Reference lists printed in the catalog (e.g., EQS sectors/industries). */
    reference?: HeadlessPaneReference[];
    screenshotReadiness?: "ready" | "partial" | "live-dom" | "unsupported";
  };
  /** One-sentence data description for non-UI consumers (e.g., Ask Gloom); defaults to template description. */
  description?: string;
  /** Excludes personal/private user-authored reports (e.g., notes) from Ask Gloom tools while keeping `fn`/exports. */
  askGloom?: false;
  argument: HeadlessPaneArgumentDef;
  /** Restricts data to US listings (e.g., "Time and sales"); non-US symbols receive a refusal pointing to their US listing. */
  usListingsOnly?: string;
  /** Additional non-US venues supported by local sources. */
  additionalListingVenues?: readonly string[];
  /** When true with `usListingsOnly`, offers US OTC lines (e.g., TCEHY for 0700.HK) when no US exchange listing exists. */
  usListingsOtc?: boolean;
  /** Optional fallback hint appended to `usListingsOnly` refusals for non-US listing `key`. */
  usListingsOnlyHint?(key: string): string;
  /** Passes `FRED:<id>` arguments straight to `load` instead of resolving as a security listing. */
  fredSeriesArgument?: boolean;
  /** Enables currency-pair resolution/suggestions (e.g., `EURUSD=X`). */
  currencyPairs?: boolean;
  /** Rewrites a typed symbol before resolution with an explanatory note (e.g., bare BTC -> BTC-USD for crypto options). */
  symbolAlias?(typed: string): { symbol: string; note: string } | null;
  /** Refuses unsupported listings before fetching, returning an error message and optional suggestion `details`. */
  refuseSymbol?(key: string): { message: string; details?: string } | null;
  /** Skips automatic moved-ticker rewriting in `fn` when the function handles moved symbols itself. */
  readsSymbolFate?: boolean;
  /** Exits 1 in `fn` when no rows or only unavailable symbols are returned (partial lists still exit 0). */
  failsWithoutData?: boolean;
  options: HeadlessPaneOptionDef[];
  /** Expands arguments before load/shot/pane execution (e.g., `--peers` adds competitors); null runs as typed. */
  expandArgument?(
    args: HeadlessPaneLoadArgs,
    ctx: HeadlessPaneContext,
  ): Promise<HeadlessArgumentExpansion | null>;
  /** Computes extra pane settings/pluginState for `shot` beyond declarative option wiring. */
  shotState?(
    args: HeadlessPaneLoadArgs,
    load: () => Promise<HeadlessPaneResultByShape[Shape]>,
    given: ReadonlySet<string>,
  ): HeadlessShotState | Promise<HeadlessShotState>;
  /** Device-only state the screenshot pane needs in its isolated persistence store. */
  shotDeviceState?: ReadonlyArray<{ pluginId: string; key: string }>;
  /** Default source/freshness metadata for all loads. */
  freshness?: HeadlessPaneFreshness;
  /** Appends report warnings as notes at the end of `--csv` exports. */
  exportWarnings?: boolean;
  /** Appends `period`, `released`, and `retrieved` columns in `--csv`/`--ndjson` for period-dated statistics. */
  exportDated?: boolean;
  columns?: HeadlessPaneColumn[];
  /** Static or result-derived report title. */
  describe?: string | ((args: HeadlessPaneLoadArgs, result?: HeadlessPaneResult) => string);
  load(
    args: HeadlessPaneLoadArgs,
    ctx: HeadlessPaneContext,
  ): HeadlessPaneResultByShape[Shape] | Promise<HeadlessPaneResultByShape[Shape]>;
  /** Trimmed result for size-bounded consumers (e.g., Ask Gloom); reports/screenshots/panes use full results. */
  compact?(
    result: HeadlessPaneResultByShape[Shape],
    args: HeadlessPaneLoadArgs,
  ): HeadlessPaneResultByShape[Shape];
}

export type HeadlessPaneResult = HeadlessPaneResultByShape[HeadlessPaneShape];

/** What `shot` merges into the captured pane for a request (`shotState`). */
export interface HeadlessShotState {
  /** Merged into the pane's settings. */
  settings?: Record<string, unknown>;
  /** Merged into the pane's plugin state, by plugin id. */
  pluginState?: Record<string, Record<string, unknown>>;
}

/** What a function runs with once it has widened its argument (`expandArgument`). */
export interface HeadlessArgumentExpansion {
  /** The argument as it would be typed: `DUOL, COUR, CHGG`. */
  argument: string;
  /** Merged into the pane's settings, which the load reads as `ctx.settings` and the pane as its own. */
  settings?: Record<string, unknown>;
  /** The pane's title when the widened argument needs saying (`RV DUOL + auto peers by industry: Airlines`). */
  title?: string;
}
