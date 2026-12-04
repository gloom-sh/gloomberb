import { useLayoutEffect, useState } from "react";

const PROMPT_SELECTOR = '[data-gloom-role="header-command-prompt"]';

type MeasuredElement = { getBoundingClientRect(): { width: number } };
type Observer = { observe(element: MeasuredElement): void; disconnect(): void };

/**
 * The open header prompt's width as the desktop and the web laid it out, in cells, or null where
 * nothing measured it (the terminal, whose prompt always gets its geometry's width).
 */
export function useLaidOutPromptWidth(enabled: boolean, cellWidthPx: number): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const doc = (globalThis as { document?: { querySelector?(selector: string): MeasuredElement | null } }).document;
    const prompt = enabled ? doc?.querySelector?.(PROMPT_SELECTOR) : null;
    if (!prompt || cellWidthPx <= 0) {
      setWidth(null);
      return;
    }
    const measure = () => setWidth(prompt.getBoundingClientRect().width / cellWidthPx);
    measure();
    const ResizeObserverCtor = (globalThis as { ResizeObserver?: new (callback: () => void) => Observer }).ResizeObserver;
    const observer = ResizeObserverCtor ? new ResizeObserverCtor(measure) : null;
    observer?.observe(prompt);
    return () => observer?.disconnect();
  }, [cellWidthPx, enabled]);
  return width;
}
