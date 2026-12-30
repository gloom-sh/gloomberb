import { createContext, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { createListenerSet } from "../../utils/listeners";

/**
 * The function a pane body belongs to: a pane's type, or the id of the research tab or nested view
 * drawn in one. It names what the offer in place of a refused read holds.
 */
export const PaneSurfaceContext = createContext<string | null>(null);

/** Whether the table under this header draws a refused read: an empty chart above it gives the offer its rows. */
export const RefusedTableContext = createContext(false);

export interface RefusedReadProps {
  /** The refusal as the failed read says it. */
  text: string;
  width?: number;
  height?: number;
  /** The failure in words, for when there is no plan to offer. */
  children: ReactNode;
}

const listeners = createListenerSet();
let offer: ComponentType<RefusedReadProps> | null = null;

/** Registers what a body draws for a read the service keeps for Gloom Pro; returns a disposer. */
export function registerRefusedReadOffer(component: ComponentType<RefusedReadProps>): () => void {
  offer = component;
  listeners.notify();
  return () => {
    if (offer !== component) return;
    offer = null;
    listeners.notify();
  };
}

const currentOffer = () => offer;

/** A refused read's body: the plan's offer where Gloom Cloud registered one, else the failure in words. */
export function RefusedRead(props: RefusedReadProps) {
  const Offer = useSyncExternalStore(listeners.subscribe, currentOffer, currentOffer);
  return Offer ? <Offer {...props} /> : <>{props.children}</>;
}
