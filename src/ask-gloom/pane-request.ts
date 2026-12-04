import { createListenerSet } from "../utils/listeners";

/** Asking Ask Gloom about a pane. */

/** A pane as Ask Gloom receives it: what it is and what it showed when asked. */
export interface AskGloomPaneAttachment {
  /** The pane instance. */
  paneId: string;
  /** Its pane type. */
  paneType: string;
  /** What its header calls it, such as `DES AAPL`. */
  title: string;
  /** The function code that opens it, such as `DES`, when one does. */
  code: string | null;
  /** The ticker it shows, when it shows one. */
  symbol: string | null;
  /** How it is set up as the user sees it: its tab, range or view. Short values only. */
  args: Readonly<Record<string, string>>;
  /** Its text as drawn when asked, bounded; null when none could be read. */
  visibleText: string | null;
  /** The pane shows personal data (`PaneDef.personalData`), so Ask Gloom asks before anything it shows leaves the device. */
  personal: boolean;
}

type AskGloomPaneHandler = (attachment: AskGloomPaneAttachment) => void;

const handlers = new Set<AskGloomPaneHandler>();
const listeners = createListenerSet();

/** Ask Gloom takes pane questions while it is registered. */
export function registerAskGloomPaneHandler(handler: AskGloomPaneHandler): () => void {
  handlers.add(handler);
  listeners.notify();
  return () => {
    if (handlers.delete(handler)) listeners.notify();
  };
}

export function canAskGloomAboutPanes(): boolean {
  return handlers.size > 0;
}

export const subscribeAskGloomAboutPanes = listeners.subscribe;

/** Hands the pane to Ask Gloom. False when nothing takes it. */
export function askGloomAboutPane(attachment: AskGloomPaneAttachment): boolean {
  if (handlers.size === 0) return false;
  for (const handler of [...handlers]) handler(attachment);
  return true;
}
