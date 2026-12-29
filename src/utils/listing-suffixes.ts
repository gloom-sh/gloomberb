/** The suffix a vendor writes a venue's symbols with (VOD.L, 0700.HK), by the exchange code it is written for. */
export const EXCHANGE_SUFFIX_MAP: Record<string, string> = {
  NASDAQ: "", NMS: "", NYSE: "", AMEX: "", ARCA: "", NYSEArca: "", BATS: "", BYX: "", IEX: "", PINK: "", OTC: "",
  TSX: ".TO", VENTURE: ".V", CSE2: ".CN", CNSX: ".CN",
  TYO: ".T", JPX: ".T", TSEJ: ".T",
  HKEX: ".HK", SEHK: ".HK", HKG: ".HK",
  SSE: ".SS", SHG: ".SS", SZSE: ".SZ", SHE: ".SZ",
  TWSE: ".TW", TPE: ".TW", TPEX: ".TWO",
  KRX: ".KS", KSE: ".KS", KOSDAQ: ".KQ",
  SGX: ".SI", SES: ".SI",
  IDX: ".JK",
  NSE: ".NS", BSE: ".BO",
  ASX: ".AX", NZE: ".NZ",
  SET: ".BK", BKK: ".BK", KLSE: ".KL", MYX: ".KL", PSE: ".PS", XPHS: "", HOSE: ".VN", HNX: "",
  LSE: ".L", LSEETF: ".L",
  XETRA: ".DE", XETR: ".DE", IBIS: ".DE", IBIS2: ".DE", FWB: ".F", FWB2: ".F", GETTEX: ".DE", TGATE: ".DE", SWB: ".SG",
  EURONEXT: ".AS", AEB: ".AS", AMS: ".AS", SBF: ".PA", EPA: ".PA", "ENEXT.BE": ".BR", BRU: ".BR", BVL: ".LS", LIS: ".LS",
  // MCE and VIE are Madrid and Vienna as Gloom Cloud names them (REP.MC, OMV.VI).
  BVME: ".MI", BIT: ".MI", BM: ".MC", MCE: ".MC",
  SIX: ".SW", EBS: ".SW", SWX: ".SW",
  SFB: ".ST", Stockholm: ".ST", OMX: ".ST", CPH: ".CO", HEX: ".HE", HEL: ".HE", OSE: ".OL", OSL: ".OL", OMXNO: ".OL", ICEX: ".IC",
  VSE: ".VI", VIE: ".VI", WSE: ".WA", GPW: ".WA", PRA: ".PR", BUX: ".BD", ATHEX: ".AT", BVB: ".RO", BIST: ".IS",
  TASE: ".TA",
  MSX: ".OM",
  JSE: ".JO",
  BHB: ".BH",
  BVMF: ".SA", MEXI: ".MX", BMV: ".MX", BYMA: ".BA", BCS: ".SN",
  TADAWUL: ".SR", QE: ".QA", DFM: ".AE", KUWAIT: ".KW",
  EGX: ".CA",
  // The Pakistan Stock Exchange (OGDC.KA, Karachi).
  PSX: ".KA",
  // The Nigerian Exchange (DANGCEM.LG, Lagos).
  NGX: ".LG",
};

// The legacy PSE suffix entry means the Philippines; the host's PSE means Prague (.PR).
const isLegacyPhilippinesEntry = ([venue, suffix]: readonly [string, string]) => venue === "PSE" && suffix === ".PS";
export const LISTING_SUFFIXES: Record<string, string> = Object.fromEntries(
  Object.entries(EXCHANGE_SUFFIX_MAP).filter((entry) => !isLegacyPhilippinesEntry(entry)),
);

// Alternate venue suffixes that resolve to an existing canonical venue without replacing its primary suffix
// (for example .IL for London International Order Book depositary receipts on LSE).
export const ALIAS_SUFFIX_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ["LSE", ".IL"],
];
