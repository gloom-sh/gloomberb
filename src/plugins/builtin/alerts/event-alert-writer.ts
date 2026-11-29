import type { EventAlertRule } from "./events";

/** What one rule handed to `EventAlertWriter.add` came to: the rule saved, or why Add Event Alert refused it. */
export type EventAlertAddResult = { rule: EventAlertRule } | { error: string };

/**
 * Add Event Alert's checks and save, for a pane that sets several rules at
 * once (ERN on a list, its earnings alerts). The alerts plugin provides it
 * while it runs; null otherwise, and then nothing can be added this way.
 */
export interface EventAlertWriter {
  /** The event alerts saved, every list of them, as Add Event Alert counts them toward its limit. */
  read(): { rules: EventAlertRule[]; error: string | null };
  /**
   * Adds each in turn as Add Event Alert's form would (its values, its checks,
   * its rule, its save) without a toast for each; what each came to, in order.
   */
  add(batch: ReadonlyArray<Record<string, string>>): Promise<EventAlertAddResult[]>;
}

let writer: EventAlertWriter | null = null;

/** Set by the alerts plugin as it starts, cleared as it stops. */
export function provideEventAlertWriter(next: EventAlertWriter | null): void {
  writer = next;
}

export function eventAlertWriter(): EventAlertWriter | null {
  return writer;
}
