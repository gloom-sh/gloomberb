import { logFailure } from "../../../utils/log-failure";
import type { CarbonBoard, CarbonHistory, EuropePowerBoard, EuropePowerHistory, GasStorageBoard, GasStorageSeasonal } from "../../../api-client/europe-energy";
import type { PowerBoard, PowerHistory } from "../../../api-client/power";
import type { PaneScreenshotEvidenceHook } from "../../../cli/pane-functions/screenshot-evidence";
import { capturedPaneSettings, readRowEvidenceEnvelope, tryEvidence, useChartDataEvidence } from "../../../cli/pane-functions/screenshot-evidence-helpers";
import { isRecord } from "../../../utils/guards";
import { fetchPowerBoard, fetchAllPowerHistory, fetchPowerTickerScopes, validatePowerBoard, validatePowerHistory } from "./client";
import { otherRows, powerTab, projectRows } from "./model";
import { fetchGasSeasonal, fetchGasStorage, validateGasStorage } from "./gas-client";
import { parseGasQuery } from "./gas-model";
import { fetchCarbonHistory, fetchCarbonPrice, fetchPowerPriceHistory, fetchPowerPrices, validateCarbonPrice, validatePowerPrices } from "./prices-client";
import { DEFAULT_PRICE_MARKET, isCarbonQuery, powerPriceMarket } from "./prices-model";
import { powerQuery } from "./query";
interface PowerEvidence {
  kind: "power";
  version: 1;
  complete: boolean;
  plottedValueCount: number;
  /** The grid board, on every tab but Prices. */
  board: PowerBoard | null;
  history: PowerHistory | null;
  /** The day-ahead board and the EUA board, on the Prices tab. */
  prices?: EuropePowerBoard | null;
  carbon?: CarbonBoard | null;
  carbonError?: string;
  /** The gas storage board, on the Prices tab's gas board. */
  gas?: GasStorageBoard | null;
  tab: string;
  rowIds: string[];
}
/** What the Prices tab draws, frozen by `shot` so the capture and its check read the same days. */
export interface PowerPricesSnapshot {
  board: EuropePowerBoard;
  /** The charted history: the selected market's, or the carbon allowance's for EPWR EUA. */
  history: EuropePowerHistory | CarbonHistory | null;
  /** Null when the server has no EUA price yet; the tab then shows the board alone. */
  carbon: CarbonBoard | null;
  /** A completed optional read that failed; older snapshots omit this field. */
  carbonError?: string;
}
/** What the gas board draws, frozen by `shot`: the board and the selected area's seasonal range. */
export interface GasStorageSnapshot {
  board: GasStorageBoard;
  seasonal: GasStorageSeasonal | null;
}
export function usePowerEvidence(board: PowerBoard | undefined, history: PowerHistory | undefined, tab: string, rowIds: string[], loading: boolean) {
  useChartDataEvidence("power", "Rendered power and grid observations", () => ({
    complete: !!board && !loading, plottedValueCount: rowIds.length, board, history: history ?? null, tab, rowIds,
  }));
}
export function usePowerPricesEvidence(prices: EuropePowerBoard | null, carbon: CarbonBoard | null, rowIds: string[], loading: boolean, carbonError?: string | null) {
  useChartDataEvidence("power", "Rendered day-ahead power and carbon prices", () => ({
    complete: !!prices && !loading, plottedValueCount: rowIds.length, board: null, history: null, prices, carbon, ...(carbonError ? { carbonError } : {}), tab: "prices", rowIds,
  }));
}
export function useGasStorageEvidence(gas: GasStorageBoard | null, rowIds: string[], loading: boolean) {
  useChartDataEvidence("power", "Rendered European gas storage", () => ({
    complete: !!gas && !loading, plottedValueCount: rowIds.length, board: null, history: null, gas, tab: "prices", rowIds,
  }));
}
export const powerScreenshotEvidence: PaneScreenshotEvidenceHook<PowerEvidence> = {
  paneId: "power", kind: "power", label: "power and grid",
  async prepare({ resolved, settings }) {
    const tab = powerTab(settings.tab ?? resolved.options.tab);
    if (tab === "prices" && parseGasQuery(resolved.createOptions?.arg)) {
      const gas = await fetchGasStorage();
      const area = parseGasQuery(resolved.createOptions?.arg)!.area.code;
      const seasonal = gas.rows.some((row) => row.code === area && row.gasDay) ? await fetchGasSeasonal(area) : null;
      return { settings: { gasStorageSnapshot: { board: gas, seasonal } satisfies GasStorageSnapshot }, financials: [] };
    }
    if (tab === "prices") {
      const board = await fetchPowerPrices();
      // Optional carbon failure travels with the board, just as it does in the live pane.
      let carbonError: string | undefined;
      const carbon = await fetchCarbonPrice().catch((error: unknown) => {
        logFailure("power.evidence", "Load carbon price for capture failed")(error);
        const message = error instanceof Error ? error.message : String(error);
        carbonError = message.trim() ? message : "Request failed";
        return null;
      });
      const arg = resolved.createOptions?.arg;
      const market = powerPriceMarket(arg)?.code ?? DEFAULT_PRICE_MARKET;
      const history = isCarbonQuery(arg) && carbon?.row.date ? await fetchCarbonHistory()
        : board.rows.some((row) => row.code === market && row.date) ? await fetchPowerPriceHistory(market) : null;
      return { settings: { powerPricesSnapshot: { board, history, carbon, ...(carbonError ? { carbonError } : {}) } satisfies PowerPricesSnapshot }, financials: [] };
    }
    const symbol = resolved.createOptions?.symbol ?? resolved.createOptions?.arg;
    const filter = powerQuery({ ...settings, ...resolved.options, tab }, symbol);
    const board = await fetchPowerBoard({ ...filter, limit: 100 });
    const history = tab === "history" ? await fetchAllPowerHistory(filter) : undefined;
    // A ticker with nothing on this tab: the counts that say where its records are, captured with the rest.
    const empty = !!symbol && tab !== "coverage" && !(tab === "history" ? history?.points.length : tab === "outcomes" ? board.rates.length
      : tab === "utilities" ? board.exposure.length : board.projects.length);
    const tickerScopes = empty && symbol ? await fetchPowerTickerScopes(symbol, tab, String(settings.context ?? resolved.options.context ?? "capacity")) : undefined;
    return { settings: { powerSnapshot: { board, ...(history ? { history } : {}), ...(tickerScopes ? { tickerScopes } : {}) } }, financials: [] };
  },
  read(value) {
    const env = readRowEvidenceEnvelope(value, "power");
    if (!env) return null;
    return tryEvidence(() => {
      const tab = powerTab(env.tab);
      if (tab === "prices" && isRecord(env.gas)) {
        const gas = validateGasStorage(env.gas as unknown as GasStorageBoard);
        return env.rowIds.every((id) => gas.rows.some((row) => row.code === id)) ? env as unknown as PowerEvidence : null;
      }
      if (tab === "prices") {
        if (!isRecord(env.prices)) return null;
        const prices = validatePowerPrices(env.prices as unknown as EuropePowerBoard);
        if (env.carbon != null) validateCarbonPrice(env.carbon as unknown as CarbonBoard);
        if (env.carbonError !== undefined && (typeof env.carbonError !== "string" || !env.carbonError.trim() || env.carbon != null)) return null;
        return env.rowIds.every((id) => prices.rows.some((row) => row.code === id)) ? env as unknown as PowerEvidence : null;
      }
      if (!isRecord(env.board)) return null;
      const board = validatePowerBoard(env.board as unknown as PowerBoard);
      const history = env.history ? validatePowerHistory(env.history as PowerHistory) : null;
      const rows = ["queue", "loads", "capacity"].includes(tab) ? projectRows(board.projects) : otherRows(tab, board, history?.points ?? []);
      return env.rowIds.every((id) => rows.some((r) => r.id === id)) ? env as unknown as PowerEvidence : null;
    });
  },
  mismatches(evidence, { resolved, payload }) {
    const settings = capturedPaneSettings(payload);
    const errors: string[] = [];
    if (evidence.tab === "prices" && evidence.gas) {
      const snapshot = settings?.gasStorageSnapshot;
      if (!isRecord(snapshot) || JSON.stringify(snapshot.board) !== JSON.stringify(evidence.gas)) errors.push("Gas storage differs from the captured data.");
    } else if (evidence.tab === "prices") {
      const snapshot = settings?.powerPricesSnapshot;
      if (!isRecord(snapshot) || JSON.stringify(snapshot.board) !== JSON.stringify(evidence.prices)
        || JSON.stringify(snapshot.carbon ?? null) !== JSON.stringify(evidence.carbon ?? null)
        || (snapshot.carbonError ?? null) !== (evidence.carbonError ?? null)) errors.push("Power prices differ from the captured data.");
    } else {
      const snapshot = settings?.powerSnapshot;
      if (!isRecord(snapshot) || JSON.stringify(snapshot.board) !== JSON.stringify(evidence.board)
        || JSON.stringify(snapshot.history ?? null) !== JSON.stringify(evidence.history)) errors.push("Power observations differ from the captured data.");
    }
    // EPWR opens the Prices tab by its settings; POWER by --tab.
    if (evidence.tab !== powerTab(resolved.options.tab ?? settings?.tab)) errors.push("Power tab does not match the requested view.");
    return errors;
  },
  unavailable(evidence) { return evidence?.complete ? [] : [evidence?.gas ? "gas storage" : evidence?.tab === "prices" ? "power prices" : "power observations"]; },
  symbols() { return []; },
};
