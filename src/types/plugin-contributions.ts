import type { ReactNode } from "react";
import type { AppConfig, ColumnConfig } from "./config";
import type { ContextMenuContext, ContextMenuItem } from "./context-menu";
import type { TickerFinancials } from "./financials";
import type { TickerInstrumentKind } from "./instrument";
import type { TickerRecord } from "./ticker";

export interface CustomColumnDef extends ColumnConfig {
  render: (ticker: TickerRecord, financials: TickerFinancials | null) => string;
}

export interface TickerResearchTabProps {
  width: number;
  height: number;
  focused: boolean;
  onCapture: (capturing: boolean) => void;
}

interface TickerResearchTabVisibilityContext {
  config: AppConfig;
  ticker: TickerRecord | null;
  financials: TickerFinancials | null | undefined;
  hasOptionsChain: boolean;
  /** True when the listing belongs to a multi-class issuer (such as China A/H/D shares). */
  hasCrossListing?: boolean;
  /** Resolved from the quote, broker contract and saved type; `equity` when nothing says otherwise. */
  instrumentKind: TickerInstrumentKind;
}

export interface TickerResearchTabDef {
  id: string;
  name: string;
  order: number;
  component: (props: TickerResearchTabProps) => ReactNode;
  /**
   * Instrument kinds this tab has data for, such as `["equity"]` for company
   * filings. Omit when every ticker has it (chart, news, notes).
   */
  instruments?: readonly TickerInstrumentKind[];
  /**
   * The tab's name for a kind of instrument it reads differently, `name` for
   * every other: a fund's Earnings view lists its distributions and splits,
   * so it is named Corporate Actions there. Any of the names opens the tab.
   */
  instrumentNames?: Partial<Record<TickerInstrumentKind, string>>;
  /** Narrower checks than `instruments`: a US listing, an options chain, a connected broker. */
  isVisible?: (context: TickerResearchTabVisibilityContext) => boolean;
  /**
   * Opens only with Gloom Cloud Pro: an account without it sees the tab's
   * wall. A ticker pane restored on this tab for such an account opens on
   * Overview, and the wall shows once someone picks the tab; the tab stays
   * saved for when the plan has Pro.
   */
  proOnly?: boolean;
}

export interface TickerAction {
  id: string;
  label: string;
  keywords: string[];
  filter?: (ticker: TickerRecord) => boolean;
  execute: (ticker: TickerRecord, financials: TickerFinancials | null) => void | Promise<void>;
}

export interface ContextMenuProviderDef {
  id: string;
  order?: number;
  contexts?: ContextMenuContext["kind"][];
  getItems(context: ContextMenuContext): ContextMenuItem[] | null | undefined;
}
