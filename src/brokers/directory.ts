/**
 * Every broker a user can connect, whichever way: signed in through the Gloom account (described by
 * the backend) or on this device through an installed adapter.
 */
import { t, tf } from "../i18n";
import type { BrokerAdapter, BrokerConfigFieldOption } from "../types/broker";
import type { SignedInBroker } from "./signed-in/client";
import { SIGNED_IN_BROKER_TYPE } from "./signed-in/profile";

export type BrokerMethod =
  | { kind: "signed-in"; broker: SignedInBroker }
  | { kind: "device"; adapter: BrokerAdapter };

export interface BrokerDirectoryEntry {
  key: string;
  name: string;
  /** Signed-in first, since it needs nothing installed or configured. */
  methods: BrokerMethod[];
}

export function buildBrokerDirectory({
  signedIn,
  adapters,
}: {
  signedIn: readonly SignedInBroker[];
  adapters: Iterable<BrokerAdapter>;
}): BrokerDirectoryEntry[] {
  const installed = [...adapters];
  const entries = new Map<string, BrokerDirectoryEntry>();
  // Signing in needs the built-in adapter, which the web app and a disabled Broker plugin lack.
  const canSignIn = installed.some((adapter) => adapter.id === SIGNED_IN_BROKER_TYPE);
  for (const broker of canSignIn ? signedIn : []) {
    if (entries.has(broker.id)) continue;
    entries.set(broker.id, { key: broker.id, name: broker.name, methods: [{ kind: "signed-in", broker }] });
  }
  for (const adapter of installed) {
    // An adapter with nothing to configure (the signed-in adapter itself) is not a way to connect.
    if (adapter.configSchema.length === 0) continue;
    const method: BrokerMethod = { kind: "device", adapter };
    const entry = entries.get(adapter.id);
    if (entry) {
      if (!entry.methods.some((candidate) => candidate.kind === "device")) entry.methods.push(method);
    } else {
      entries.set(adapter.id, { key: adapter.id, name: adapter.name, methods: [method] });
    }
  }
  return [...entries.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/** How a broker connects, beside its name in a list of brokers. */
export function brokerMethodSummary(entry: BrokerDirectoryEntry): string {
  const signsIn = entry.methods.some((method) => method.kind === "signed-in");
  const onDevice = entry.methods.some((method) => method.kind === "device");
  if (signsIn && onDevice) return t("Sign in, or on this device");
  return signsIn ? t("Sign in") : t("On this device");
}

/**
 * The method summary with what the broker says of itself, for a list that gives each broker a line
 * under its name: "Sign in · Brokerages you link in SnapTrade" for one that is not itself a broker.
 */
export function brokerDirectorySummary(entry: BrokerDirectoryEntry): string {
  const described = entry.methods.find((method) => method.kind === "signed-in")?.broker.description?.trim();
  const summary = brokerMethodSummary(entry);
  return described ? `${summary} · ${described}` : summary;
}

const DAY_MS = 24 * 60 * 60_000;

/** The adapter's way to connect through the broker's end-of-day Flex statement, as it declares it. */
export function brokerFlexMode(adapter: BrokerAdapter): BrokerConfigFieldOption | undefined {
  return adapter.configSchema.find((field) => field.key === "connectionMode")?.options?.find((option) => option.value === "flex");
}

/**
 * What connecting this way costs, in a few words beside its label, for a broker that ends each sign-in
 * on a clock: that, or a statement read once a day. Null where the sign-in lasts, as nothing sets the
 * two apart then, and where the backend does not say.
 */
export function brokerMethodTradeoff(entry: BrokerDirectoryEntry, method: BrokerMethod): string | null {
  const signIn = entry.methods.find((candidate) => candidate.kind === "signed-in");
  const days = Math.round((signIn?.broker.signInLifetimeMs ?? 0) / DAY_MS);
  if (days < 2) return null;
  if (method.kind === "signed-in") return tf("Ends every {count} days", { count: days });
  // Named, since the adapter may connect in other ways that this does not describe.
  const flex = brokerFlexMode(method.adapter);
  return flex ? tf("{mode}: daily updates while its token lasts", { mode: t(flex.label) }) : null;
}

export function brokerMethodLabel(entry: BrokerDirectoryEntry, method: BrokerMethod): string {
  if (method.kind === "signed-in") {
    return entry.methods.some((candidate) => candidate.kind === "device") ? t("Sign in (recommended)") : t("Sign in");
  }
  return entry.methods.length > 1 ? tf("On this device ({broker})", { broker: method.adapter.name }) : method.adapter.name;
}
