import type { PluginPersistence } from "../../../../types/plugin";
import { createListenerSet } from "../../../../utils/listeners";

/** Which remote assistants may control this terminal. */
export type AssistantDecision = "always" | "session" | "deny";

export interface AssistantGrant {
  clientId: string;
  name: string;
  decision: AssistantDecision;
  decidedAt: number;
  lastUsedAt: number | null;
}

const GRANTS_STATE_PREFIX = "terminal-relay:grants:account:";
const DEVICE_STATE_PREFIX = "terminal-relay:device:account:";
const TERMINAL_RELAY_GRANTS_SCHEMA_VERSION = 2;
const TERMINAL_RELAY_DEVICE_SCHEMA_VERSION = 2;
const MAX_GRANTS = 50;

function grantsStateKey(accountId: string): string {
  return `${GRANTS_STATE_PREFIX}${encodeURIComponent(accountId)}`;
}

function deviceStateKey(accountId: string): string {
  return `${DEVICE_STATE_PREFIX}${encodeURIComponent(accountId)}`;
}

interface StoredGrants {
  accountId: string;
  grants: AssistantGrant[];
}

interface StoredDevice {
  accountId: string;
  id: string;
}

function isGrant(value: unknown): value is AssistantGrant {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.clientId === "string"
    && typeof record.name === "string"
    && (record.decision === "always" || record.decision === "deny")
    && typeof record.decidedAt === "number";
}

function randomDeviceId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class TerminalRelayGrants {
  private persistence: PluginPersistence | null = null;
  private accountId: string | null = null;
  private stored = new Map<string, AssistantGrant>();
  private readonly session = new Map<string, AssistantGrant>();
  private readonly listeners = createListenerSet();
  private listed: AssistantGrant[] = [];

  attach(persistence: PluginPersistence, accountId: string | null = null): void {
    this.persistence = persistence;
    this.accountId = accountId || null;
    this.session.clear();
    this.stored = this.loadStored(this.accountId);
    this.emit();
  }

  /** Switches the active account, clearing session grants and loading only the new account's stored grants. */
  setAccount(accountId: string | null): void {
    const next = accountId || null;
    if (next === this.accountId) return;
    this.accountId = next;
    this.session.clear();
    this.stored = this.loadStored(next);
    this.emit();
  }

  detach(): void {
    this.persistence = null;
    this.accountId = null;
    this.stored.clear();
    this.session.clear();
    this.emit();
  }

  get attached(): boolean {
    return this.persistence !== null;
  }

  get currentAccountId(): string | null {
    return this.accountId;
  }

  /** A random id for this account on this profile, created once; nothing about the machine is in it. */
  deviceId(): string | null {
    if (!this.persistence || !this.accountId) return null;
    const key = deviceStateKey(this.accountId);
    const stored = this.persistence.getState<unknown>(key, { schemaVersion: TERMINAL_RELAY_DEVICE_SCHEMA_VERSION });
    if (
      stored
      && typeof stored === "object"
      && !Array.isArray(stored)
      && (stored as Partial<StoredDevice>).accountId === this.accountId
      && typeof (stored as Partial<StoredDevice>).id === "string"
      && /^[a-f0-9]{32}$/.test((stored as StoredDevice).id)
    ) {
      return (stored as StoredDevice).id;
    }
    const id = randomDeviceId();
    this.persistence.setState(
      key,
      { accountId: this.accountId, id } satisfies StoredDevice,
      { schemaVersion: TERMINAL_RELAY_DEVICE_SCHEMA_VERSION },
    );
    return id;
  }

  decision(clientId: string): AssistantDecision | null {
    return this.session.get(clientId)?.decision ?? this.stored.get(clientId)?.decision ?? null;
  }

  decide(clientId: string, name: string, decision: AssistantDecision, now = Date.now()): void {
    if (!this.accountId) return;
    const grant: AssistantGrant = { clientId, name, decision, decidedAt: now, lastUsedAt: null };
    if (decision === "session") {
      this.session.set(clientId, grant);
      this.stored.delete(clientId);
    } else {
      this.session.delete(clientId);
      this.stored.set(clientId, grant);
    }
    this.persist();
  }

  markUsed(clientId: string, now = Date.now()): void {
    const grant = this.session.get(clientId) ?? this.stored.get(clientId);
    if (!grant) return;
    grant.lastUsedAt = now;
    this.emit();
  }

  /** Forgets an assistant, so its next call asks again. */
  forget(clientId: string): void {
    const had = this.session.delete(clientId) || this.stored.has(clientId);
    this.stored.delete(clientId);
    if (had) this.persist();
  }

  /** The same array until something changes, so React can subscribe to it. */
  list(): AssistantGrant[] {
    return this.listed;
  }

  subscribe(listener: () => void): () => void {
    return this.listeners.subscribe(listener);
  }

  private loadStored(accountId: string | null): Map<string, AssistantGrant> {
    if (!this.persistence || !accountId) return new Map();
    const raw = this.persistence.getState<unknown>(grantsStateKey(accountId), {
      schemaVersion: TERMINAL_RELAY_GRANTS_SCHEMA_VERSION,
    });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Map();
    const record = raw as Partial<StoredGrants>;
    if (record.accountId !== accountId || !Array.isArray(record.grants)) return new Map();
    return new Map(
      record.grants
        .filter(isGrant)
        .map((grant) => [grant.clientId, { ...grant, lastUsedAt: grant.lastUsedAt ?? null }]),
    );
  }

  private persist(): void {
    const kept = [...this.stored.values()]
      .sort((left, right) => right.decidedAt - left.decidedAt)
      .slice(0, MAX_GRANTS);
    this.stored = new Map(kept.map((grant) => [grant.clientId, grant]));
    if (this.persistence && this.accountId) {
      this.persistence.setState(
        grantsStateKey(this.accountId),
        { accountId: this.accountId, grants: kept } satisfies StoredGrants,
        { schemaVersion: TERMINAL_RELAY_GRANTS_SCHEMA_VERSION },
      );
    }
    this.emit();
  }

  private emit(): void {
    this.listed = [...this.session.values(), ...this.stored.values()]
      .map((grant) => ({ ...grant }))
      .sort((left, right) => (right.lastUsedAt ?? right.decidedAt) - (left.lastUsedAt ?? left.decidedAt));
    this.listeners.notify();
  }
}

export const terminalRelayGrants = new TerminalRelayGrants();
