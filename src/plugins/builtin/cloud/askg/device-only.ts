import { isLocalOnlyPortfolio, localOnlyScope } from "../../../../sync/local-only";
import type { AppConfig } from "../../../../types/config";
import type { BrokerAccount } from "../../../../types/trading";
import { escapeRegExp } from "../../../../utils/format";
import { isRecord } from "../../../../utils/guards";
import { normalizeJson } from "./json";
import type { JsonValue } from "./protocol";

export type ASKGDeviceOnlyAccounts = Readonly<Record<string, readonly BrokerAccount[]>>;

const ROW_ID_FIELDS = new Set([
  "id", "brokerInstanceId", "brokerAccountId", "brokerageAccountId", "accountId", "portfolioId", "portfolio",
]);
const PANE_FIELDS = new Set(["params", "settings", "runtimeState", "paneState", "pluginState"]);

export function askgDeviceOnlyFilter(config: AppConfig | undefined, accounts?: ASKGDeviceOnlyAccounts) {
  if (!config) return null;
  const scope = localOnlyScope(config);
  if (!scope) return null;

  const ids = new Set([...scope.instanceIds, ...scope.portfolioIds]);
  const names = new Set<string>();
  for (const instance of config.brokerInstances) {
    if (!scope.instanceIds.has(instance.id)) continue;
    names.add(instance.label);
    for (const account of accounts?.[instance.id] ?? []) {
      ids.add(account.accountId);
      if (account.brokerageAccountId) ids.add(account.brokerageAccountId);
      names.add(account.name);
    }
  }
  for (const portfolio of config.portfolios) {
    if (!isLocalOnlyPortfolio(portfolio, scope)) continue;
    if (portfolio.brokerAccountId) ids.add(portfolio.brokerAccountId);
    names.add(portfolio.name);
  }

  const terms = [...new Set([...ids, ...names].filter(Boolean).flatMap((value) => [value, encodeURIComponent(value)]))];
  const brokerIds = [...scope.instanceIds].map(escapeRegExp).join("|");
  const alternatives = terms.sort((left, right) => right.length - left.length).map(escapeRegExp).join("|");
  const references = new RegExp(
    `(^|[^\\p{L}\\p{N}_-])(broker:(?:${brokerIds}):[^\\s,/"'\\]}]+|${alternatives})(?=$|[^\\p{L}\\p{N}_-])`,
    "gu",
  );
  const text = (value: string) => value.replace(references, "$1[device-only]");
  const isPrivateId = (value: string) => ids.has(value) || isLocalOnlyPortfolio({ id: value }, scope);
  const hasPrivateIdentity = (record: Record<string, unknown>) => Object.entries(record).some(([key, value]) => (
    ROW_ID_FIELDS.has(key) && typeof value === "string" && isPrivateId(value)
  ));
  const isPrivateRow = (record: Record<string, unknown>) => {
    if ("layout" in record || ("paneId" in record && "instanceId" in record)) return false;
    if (hasPrivateIdentity(record) || (isRecord(record.metadata) && hasPrivateIdentity(record.metadata))) return true;
    if (typeof record.brokerInstanceId === "string" || typeof record.accountId === "string" || typeof record.portfolioId === "string") return false;
    return [record.name, record.label].some((value) => typeof value === "string" && text(value) !== value);
  };

  function filter(value: JsonValue, field = ""): JsonValue | undefined {
    if (typeof value === "string") return isPrivateId(value) || names.has(value) ? undefined : text(value);
    if (Array.isArray(value)) return value.map((entry) => filter(entry)).filter((entry) => entry !== undefined);
    if (!isRecord(value)) return value;
    if (!PANE_FIELDS.has(field) && isPrivateRow(value)) return undefined;
    const entries = [];
    for (const [key, entry] of Object.entries(value)) {
      if (text(key) !== key) continue;
      const filtered = filter(entry, key);
      if (filtered !== undefined) entries.push([key, filtered]);
    }
    return Object.fromEntries(entries);
  }

  return {
    text,
    data: (value: unknown) => value === undefined ? undefined : filter(normalizeJson(value)),
  };
}
