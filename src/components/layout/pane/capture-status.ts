import { createContext, useContext } from "react";

export const PaneCaptureContext = createContext(false);

export function usePaneCapture(): boolean {
  return useContext(PaneCaptureContext);
}

/**
 * True inside a `gloom shot` whose status line dates the pane's data: the
 * pane's own `as of` text (a query bar's `asOf`) is left out, so the date is
 * said once. False everywhere else.
 */
export const CaptureDatesDataContext = createContext(false);

export function useCaptureDatesData(): boolean {
  return useContext(CaptureDatesDataContext);
}

/**
 * The rows a capture gives each chart its scrolling body's bottom edge cuts,
 * by the chart's capture id. A capture of a set height cannot grow to show
 * such a chart whole and draws no top slice of one, so the chart is drawn
 * again in the rows above the edge. Null outside a capture.
 */
export const CaptureChartRowsContext = createContext<ReadonlyMap<string, number> | null>(null);
