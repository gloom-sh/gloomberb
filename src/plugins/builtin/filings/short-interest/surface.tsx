import { sgxVolumeSymbol } from "../short-volume/sgx";
import { jpxSymbol } from "./jpx";
import { balanceListing } from "./exchange-balances";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { ExchangePositionsPane } from "./exchange-positions-pane";
import { sfcSymbol } from "./sfc";
import { useEffect, useState } from "react";
import { Box } from "../../../../ui";
import { PaneFooterScope, usePaneFooter, usePaneTabs } from "../../../../components";
import type { PaneProps } from "../../../../types/plugin";
import { useCommandTab } from "../../shared/command-tab";
import { ShortVolumePane } from "../short-volume/pane";
import { ShortInterestView } from "./pane";
import { ShortSidePublicationPane } from "./publications-pane";
import { RemoteUiShownScope } from "../../../../remote/semantic-tree";

type ShortSideTab = "interest" | "volume" | "ftd" | "ats";
const TABS: { value: ShortSideTab; label: string }[] = [{ value: "interest", label: "Interest" }, { value: "volume", label: "Daily volume" },
  { value: "ftd", label: "Fails to deliver" }, { value: "ats", label: "Weekly ATS/OTC" }];
export function ShortInterestSurface({ nested = false, ...props }: Pick<PaneProps, "width" | "height" | "focused"> & {
  /** Inside Ticker Research, whose own tab strip keeps h/l and the arrows. */
  nested?: boolean;
}) {
  const { ticker } = usePaneTickerIdentity();
  const balances = ticker && balanceListing(ticker.metadata.ticker, ticker.metadata.exchange);
  const sgx = ticker && sgxVolumeSymbol(ticker.metadata.ticker, ticker.metadata.exchange);
  const jp = ticker && jpxSymbol(ticker.metadata.ticker, ticker.metadata.exchange);
  const hk = ticker && sfcSymbol(ticker.metadata.ticker, ticker.metadata.exchange);
  const listing = balances || (jp ? { symbol: jp, exchange: "JPX" as const } : hk ? { symbol: hk, exchange: "HKEX" as const } : null);
  const [tab, setTab] = useCommandTab("short-interest", "short-interest:tab", ["interest", "volume", "ftd", "ats"], sgx && nested ? "volume" : "interest");
  const [mounted, setMounted] = useState<Set<string>>(() => new Set([tab]));
  useEffect(() => { setMounted((current) => current.has(tab) ? current : new Set([...current, tab])); }, [tab]);
  // Nested in Ticker Research the title bar belongs to the research tabs, so
  // the desktop switches views from the query bar and the terminal strip
  // leaves h/l to the research tabs.
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: TABS, activeValue: tab, onSelect: (value) => {
      const next = TABS.find((item) => item.value === value);
      if (next) setTab(next.value);
    }, focused: props.focused, keyboardNavigation: !nested, dense: true, queryBarWidth: props.width,
  });
  // The strip answers h/l only where it is the pane's own strip; `v` switches
  // views everywhere, including under Ticker Research's strip.
  usePaneFooter("short-interest:view", () => ({
    hints: [{ id: "view", key: "v", label: "iew", onPress: () => setTab(TABS[(TABS.findIndex(({ value }) => value === tab) + 1) % TABS.length]!.value) }],
  }), [setTab, tab]);
  const height = Math.max(1, props.height - tabRows);
  return <Box width={props.width} height={props.height} flexDirection="column">
    {tabStrip}
    {TABS.map(({ value }) => mounted.has(value) || value === tab ? <Box key={value} visible={value === tab} height={height} flexGrow={1} flexBasis={0} overflow="hidden">
      <RemoteUiShownScope shown={value === tab}><PaneFooterScope active={value === tab}>
        {value === "volume" && sgx ? <ExchangePositionsPane key={sgx} symbol={sgx} venue="SGX" {...props} height={height} focused={props.focused && value === tab} />
          : value === "volume" ? <ShortVolumePane {...props} height={height} focused={props.focused && value === tab} />
          : value === "ftd" || value === "ats" ? <ShortSidePublicationPane {...props} kind={value} height={height} focused={props.focused && value === tab} />
          : listing ? <ExchangePositionsPane key={listing.symbol + listing.exchange} symbol={listing.symbol} venue={listing.exchange} {...props} height={height} focused={props.focused && value === tab} />
          : <ShortInterestView {...props} height={height} focused={props.focused && value === tab} />}
      </PaneFooterScope></RemoteUiShownScope>
    </Box> : null)}
  </Box>;
}

export function ShortInterestResearchTab(props: Pick<PaneProps, "width" | "height" | "focused">) {
  return <ShortInterestSurface {...props} nested />;
}
