import { createContext, useContext } from "react";

export const PaneCaptureContext = createContext(false);

export function usePaneCapture(): boolean {
  return useContext(PaneCaptureContext);
}

/**
 * True inside a `gloom shot` whose status line dates the pane's data: the pane's own `as of` text (a
 * query bar's `asOf`) is left out, so the date is said once.
 */
export const CaptureDatesDataContext = createContext(false);

export function useCaptureDatesData(): boolean {
  return useContext(CaptureDatesDataContext);
}

/** The rows a capture gives each chart its scrolling body's bottom edge cuts, by the chart's capture id. */
export const CaptureChartRowsContext = createContext<ReadonlyMap<string, number> | null>(null);
