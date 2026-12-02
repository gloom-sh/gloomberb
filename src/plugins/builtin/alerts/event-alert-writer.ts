import type { CommandDef } from "../../../types/plugin-commands";
import type { EventAlertRule } from "./events";

/** What one rule handed to `EventAlertWriter.add` came to: the rule saved, or why Add Event Alert refused it. */
export type EventAlertAddResult = { rule: EventAlertRule } | { error: string };

/**
 * Add Event Alert's checks and save, for a pane that sets several rules at
 * once (ERN on a list, its earnings alerts). It comes with the Add Event Alert
 * a registry holds; with none, nothing can be added this way.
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

/** Each Add Event Alert registration's writer, so it lives and goes with the command in that registry. */
const writers = new WeakMap<CommandDef, EventAlertWriter>();

/** Add Event Alert's command, with `writer` as its writer while a registry holds it. */
export function withEventAlertWriter(writer: EventAlertWriter, command: CommandDef): CommandDef {
  writers.set(command, writer);
  return command;
}

/**
 * The writer of the Add Event Alert `registry` holds: none once the alerts
 * plugin leaves that registry, whatever another registry has registered.
 */
export function eventAlertWriter(registry: { readonly commands: ReadonlyMap<string, CommandDef> } | null | undefined): EventAlertWriter | null {
  const command = registry?.commands.get("set-event-alert");
  return command ? writers.get(command) ?? null : null;
}
