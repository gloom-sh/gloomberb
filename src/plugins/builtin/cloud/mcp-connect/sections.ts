/** EXTENSION POINT for the "Connect an AI assistant" dialog. */
import { useSyncExternalStore, type ComponentType } from "react";
import { createListenerSet } from "../../../../utils/listeners";

export interface McpConnectSectionProps {
  /** Content width in cells. */
  width: number;
  /** The dialog's keyboard scope, for `useDialogKeyboard`. */
  dialogId?: string;
  /** Closes the dialog, for a section that sends the person somewhere else. */
  dismiss?: () => void;
}

export interface McpConnectSection {
  id: string;
  /** Lower first. */
  order?: number;
  Component: ComponentType<McpConnectSectionProps>;
}

const sections = new Map<string, McpConnectSection>();
const listeners = createListenerSet();
let snapshot: readonly McpConnectSection[] = [];

function publish(): void {
  snapshot = [...sections.values()].sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  listeners.notify();
}

/** Adds a section to the dialog; the returned function removes it. A second registration with the same id replaces the first. */
export function registerMcpConnectSection(section: McpConnectSection): () => void {
  sections.set(section.id, section);
  publish();
  return () => {
    if (sections.get(section.id) !== section) return;
    sections.delete(section.id);
    publish();
  };
}

/** The registered sections, in order; follows registrations made while the dialog is open. */
export function useMcpConnectSections(): readonly McpConnectSection[] {
  return useSyncExternalStore(listeners.subscribe, () => snapshot, () => snapshot);
}
