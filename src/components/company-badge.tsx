import { Box, Text, TextAttributes, useUiCapabilities } from "../ui";
import { useThemeColors } from "../theme/theme-context";
import { CompanyLogoMark } from "./company-logo";

const EXCHANGE_SUFFIX_MAP: Readonly<Record<string, string>> = {
  HK: "HKEX",
  HKEX: "HKEX",
  T: "JPX",
  JP: "JPX",
  JPX: "JPX",
  KS: "KRX",
  KRX: "KRX",
  KQ: "KOSDAQ",
  KOSDAQ: "KOSDAQ",
  TW: "TWSE",
  TWSE: "TWSE",
  TWO: "TPEX",
  TPEX: "TPEX",
  SS: "SSE",
  SSE: "SSE",
  SZ: "SZSE",
  SZSE: "SZSE",
  SI: "SGX",
  SGX: "SGX",
  AX: "ASX",
  ASX: "ASX",
  NS: "NSE",
  NSE: "NSE",
  KL: "BURSAMY",
  BURSAMY: "BURSAMY",
  BK: "SET",
  SET: "SET",
  JK: "JAKARTA",
  JAKARTA: "JAKARTA",
  VN: "HOSE",
  HOSE: "HOSE",
};

const SHORT_EXCHANGE_MAP: Readonly<Record<string, string>> = {
  HKEX: "HK",
  JPX: "T",
  KRX: "KS",
  KOSDAQ: "KQ",
  TWSE: "TW",
  TPEX: "TWO",
  SSE: "SS",
  SZSE: "SZ",
  SGX: "SI",
  ASX: "AX",
};

/**
 * Normalizes ticker formats like `0341.HK` or `700:HK` into canonical
 * `CODE:EXCHANGE` form for logo lookup and ticker navigation.
 */
export function normalizeBadgeSymbol(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;

  const colonMatch = /^([A-Z0-9.-]+):([A-Z]+)$/.exec(trimmed);
  if (colonMatch) {
    let code = colonMatch[1]!;
    const exch = EXCHANGE_SUFFIX_MAP[colonMatch[2]!] ?? colonMatch[2]!;
    if (exch === "HKEX" && /^\d{1,4}$/.test(code)) code = code.padStart(4, "0");
    return `${code}:${exch}`;
  }

  const dotMatch = /^([A-Z0-9-]+)\.([A-Z]{1,6})$/.exec(trimmed);
  if (dotMatch) {
    let code = dotMatch[1]!;
    const exch = EXCHANGE_SUFFIX_MAP[dotMatch[2]!];
    if (!exch) return trimmed;
    if (exch === "HKEX" && /^\d{1,4}$/.test(code)) code = code.padStart(4, "0");
    return `${code}:${exch}`;
  }

  return trimmed;
}

/** Concise display label (`0341:HKEX` -> `0341.HK`). */
function displayBadgeSymbol(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim().toUpperCase();
  const parts = trimmed.split(":");
  if (parts.length === 2) {
    const [code, exch] = parts;
    const short = SHORT_EXCHANGE_MAP[exch!];
    if (short) return `${code}.${short}`;
    if (exch === "US" || exch === "NYSE" || exch === "NASDAQ") return code!;
  }
  return trimmed;
}

export interface CompanyBadgeProps {
  symbol?: string | null;
  name?: string | null;
  exchange?: string;
  onOpen?: (symbol: string) => void;
}

const NATIVE_PILL_STYLE = {
  borderRadius: "var(--gloom-radius-sm)",
  alignItems: "center",
  gap: "var(--gloom-space-xs)",
  cursor: "pointer",
} as const;

const NATIVE_STATIC_PILL_STYLE = {
  borderRadius: "var(--gloom-radius-sm)",
  alignItems: "center",
  gap: "var(--gloom-space-xs)",
} as const;

/**
 * Clickable company badge with its logo icon (on desktop and web) and ticker
 * label, built on `CompanyLogoMark`. Opens the ticker when clicked.
 */
export function CompanyBadge({ symbol, name, exchange, onOpen }: CompanyBadgeProps) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const canonical = normalizeBadgeSymbol(symbol);
  const tickerText = displayBadgeSymbol(canonical ?? symbol);
  const shortName = name?.trim() ?? "";
  const showName = shortName.length > 0 && shortName.toUpperCase() !== tickerText.toUpperCase();
  const clickable = Boolean(canonical && onOpen);

  if (!tickerText && !shortName) return null;

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      paddingX={1}
      backgroundColor={colors.panel}
      style={desktop ? (clickable ? NATIVE_PILL_STYLE : NATIVE_STATIC_PILL_STYLE) : undefined}
      role={clickable ? "button" : undefined}
      aria-label={tickerText || shortName}
      onMouseDown={clickable ? (event: { stopPropagation?: () => void; preventDefault?: () => void }) => {
        event.stopPropagation?.();
        event.preventDefault?.();
        if (canonical) onOpen?.(canonical);
      } : undefined}
    >
      {desktop && canonical ? (
        <CompanyLogoMark symbol={canonical} exchange={exchange} name={shortName || tickerText} size="row" />
      ) : null}
      {tickerText ? (
        <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD}>
          {tickerText}
        </Text>
      ) : null}
      {showName ? (
        <Text fg={colors.textDim}>
          {tickerText ? ` ${shortName.length > 24 ? `${shortName.slice(0, 23)}…` : shortName}` : shortName}
        </Text>
      ) : null}
    </Box>
  );
}
