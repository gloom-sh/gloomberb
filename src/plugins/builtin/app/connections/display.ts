import { getLanguage, type AppLanguage } from "../../../../i18n";
import {
  localizeScopedColumns,
  scopedHint,
  scopedTemplate,
  scopedText,
} from "../../../../i18n/scoped-display";
import type { DataTableColumn } from "../../../../components";
import type { ConnectionHealthStatus, ConnectionSocketState } from "../../../../core/connection-health";

const CONNECTIONS_CONTEXT = "connections:";

export function connectionsText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(CONNECTIONS_CONTEXT, text, language);
}

export function connectionsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(CONNECTIONS_CONTEXT, template, params, language);
}

export function connectionsHint(
  action: string,
  suffix: string,
  language: AppLanguage = getLanguage(),
): string {
  return scopedHint(CONNECTIONS_CONTEXT, action, suffix, language);
}

export function localizeConnectionColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  return localizeScopedColumns(CONNECTIONS_CONTEXT, columns, language);
}

export function connectionKindLabel(kind: string, language: AppLanguage = getLanguage()): string {
  const english = kind === "asset-data" ? "Market data"
    : kind === "news" ? "News"
      : kind === "api" ? "Request"
        : kind === "websocket" ? "Live feed"
          : kind === "capability" ? "Plugin"
            : "Connection";
  return connectionsText(english, language);
}

export function connectionStatusLabel(status: ConnectionHealthStatus, language: AppLanguage = getLanguage()): string {
  const english = status === "connected" ? "Connected"
    : status === "connecting" ? "Connecting"
      : status === "disconnected" ? "Disconnected"
        : status === "error" ? "Error"
          : "Idle";
  return connectionsText(english, language);
}

export function connectionSocketLabel(state: ConnectionSocketState, language: AppLanguage = getLanguage()): string {
  return connectionsText(state[0]!.toUpperCase() + state.slice(1), language);
}
