import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from "react";
import type { RemoteUiNodeSnapshot } from "./types";

type RemoteUiAction = (input?: unknown) => unknown | Promise<unknown>;

export interface RemoteUiNodeRegistration {
  role: string;
  /** The pane instance the node is drawn in, set from RemoteUiPaneScope. */
  paneId?: string;
  /**
   * Drawn in a tab kept mounted behind the one on screen (RemoteUiShownScope): the tree leaves it out, so what reads
   * the pane (`ui://tree`, a rendered-view capture) reads the tab on screen and not the ones visited before it.
   */
  hidden?: boolean;
  label?: string;
  disabled?: boolean;
  actions?: Record<string, RemoteUiAction | undefined>;
  metadata?: Record<string, unknown>;
  /** Defers expensive metadata projection until a remote snapshot requests it. */
  getMetadata?: () => Record<string, unknown>;
  /**
   * What the tree leaves out for its size, read only for this one node
   * (`ui://node/{id}`): a table's every row. Merged over its metadata.
   */
  getDetail?: () => Record<string, unknown>;
}

interface RegisteredRemoteUiNode {
  id: string;
  registration: RemoteUiNodeRegistration;
}

export interface RemoteUiRegistry {
  register(id: string, registration: RemoteUiNodeRegistration): void;
  unregister(id: string): void;
  snapshot(): RemoteUiNodeSnapshot[];
  /**
   * The nodes of one role, without projecting the rest (a table's rows, a
   * chart's data): the open form is read this way on every change.
   */
  snapshotRole?(role: string): RemoteUiNodeSnapshot[];
  /** One node as the tree has it, with its detail; null when it is not on screen. */
  detail(nodeId: string): RemoteUiNodeSnapshot | null;
  /** Runs one of a node's actions; a node not on screen (unknown, or hidden) throws the same error. */
  invoke(nodeId: string, action: string, input?: unknown): Promise<unknown>;
}

const RemoteUiRegistryContext = createContext<RemoteUiRegistry | null>(null);

function nodeSnapshot(node: RegisteredRemoteUiNode): RemoteUiNodeSnapshot {
  return remoteUiNodeSnapshot(node.id, node.registration);
}

/** A registered node as `ui://tree` lists it. */
export function remoteUiNodeSnapshot(id: string, registration: RemoteUiNodeRegistration): RemoteUiNodeSnapshot {
  return {
    id,
    role: registration.role,
    label: registration.label,
    disabled: registration.disabled,
    actions: Object.entries(registration.actions ?? {})
      .filter((entry): entry is [string, RemoteUiAction] => typeof entry[1] === "function")
      .map(([action]) => action)
      .sort(),
    metadata: registration.getMetadata?.() ?? registration.metadata,
    ...(registration.paneId ? { paneId: registration.paneId } : {}),
  };
}

export function createRemoteUiRegistry(): RemoteUiRegistry {
  const nodes = new Map<string, RegisteredRemoteUiNode>();
  const shown = () => [...nodes.values()].filter((node) => !node.registration.hidden);

  return {
    register(id, registration) {
      nodes.set(id, { id, registration });
    },
    unregister(id) {
      nodes.delete(id);
    },
    snapshot() {
      return shown().map(nodeSnapshot);
    },
    snapshotRole(role) {
      return shown().filter((node) => node.registration.role === role).map(nodeSnapshot);
    },
    detail(nodeId) {
      const node = nodes.get(nodeId);
      if (!node || node.registration.hidden) return null;
      const snapshot = nodeSnapshot(node);
      const detail = node.registration.getDetail?.();
      return detail ? { ...snapshot, metadata: { ...snapshot.metadata, ...detail } } : snapshot;
    },
    async invoke(nodeId, action, input) {
      const node = nodes.get(nodeId);
      // A node in a tab behind the one shown is not on screen, so it runs nothing and
      // answers as a node that does not exist: what is behind a tab cannot be found by id.
      if (!node || node.registration.hidden) throw new Error(`No UI node "${nodeId}" is on screen.`);
      const registration = node.registration;
      if (registration.disabled) throw new Error(`UI node "${nodeId}" is disabled.`);
      const handler = registration.actions?.[action];
      if (typeof handler !== "function") {
        throw new Error(`UI node "${nodeId}" does not expose action "${action}".`);
      }
      return await handler(input);
    },
  };
}

export function RemoteUiRegistryProvider({
  children,
  registry,
}: {
  children: ReactNode;
  registry?: RemoteUiRegistry;
}) {
  const registryRef = useRef<RemoteUiRegistry | null>(registry ?? null);
  if (!registryRef.current) {
    registryRef.current = createRemoteUiRegistry();
  }
  return (
    <RemoteUiRegistryContext value={registryRef.current}>
      {children}
    </RemoteUiRegistryContext>
  );
}

export function useRemoteUiRegistry(): RemoteUiRegistry | null {
  return useContext(RemoteUiRegistryContext);
}

const RemoteUiScopeContext = createContext<string | null>(null);

/**
 * Names the surface the kit buttons below belong to, as `metadata.scope`. The
 * form modal marks its own "form", and `ui.invokeMatching` tries those first
 * while it is open, since it sits over every pane.
 */
export function RemoteUiScope({ scope, children }: { scope: string; children: ReactNode }) {
  return <RemoteUiScopeContext value={scope}>{children}</RemoteUiScopeContext>;
}

export function useRemoteUiScope(): string | null {
  return useContext(RemoteUiScopeContext);
}

const RemoteUiPaneContext = createContext<string | null>(null);

/** Tags the nodes drawn below with the pane instance they belong to. */
export function RemoteUiPaneScope({ paneId, children }: { paneId: string; children: ReactNode }) {
  return <RemoteUiPaneContext value={paneId}>{children}</RemoteUiPaneContext>;
}

const RemoteUiShownContext = createContext(true);

/**
 * Marks what is drawn below as on screen or not: a tab kept mounted behind the
 * one shown (`Box visible={active}`) wraps its body in this with `shown={active}`,
 * and its nodes leave the tree until it is shown again. A scope inside a hidden
 * one stays hidden.
 */
export function RemoteUiShownScope({ shown, children }: { shown: boolean; children: ReactNode }) {
  const outer = useContext(RemoteUiShownContext);
  return <RemoteUiShownContext value={outer && shown}>{children}</RemoteUiShownContext>;
}

let nextRemoteNodeSequence = 0;

/**
 * Every Box and Text on screen passes through here, and almost none of them
 * are interactive. The id and the registration wrapper are created the first
 * time a node registers, so a plain element costs two refs and an effect that
 * returns at once.
 */
export function useRemoteUiNode(registration: RemoteUiNodeRegistration | null | undefined): string | null {
  const registry = useRemoteUiRegistry();
  const paneId = useContext(RemoteUiPaneContext);
  const nodeIdRef = useRef<string | null>(null);
  const registrationRef = useRef(registration);
  registrationRef.current = registration;
  const paneIdRef = useRef(paneId);
  paneIdRef.current = paneId;
  const shown = useContext(RemoteUiShownContext);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const dynamicRegistrationRef = useRef<RemoteUiNodeRegistration | null>(null);
  const registered = registration != null;
  if (registered && !nodeIdRef.current) {
    nextRemoteNodeSequence += 1;
    nodeIdRef.current = `ui:${nextRemoteNodeSequence.toString(36)}`;
    dynamicRegistrationRef.current = {
      get role() { return registrationRef.current?.role ?? "unknown"; },
      get paneId() { return registrationRef.current?.paneId ?? paneIdRef.current ?? undefined; },
      get hidden() { return registrationRef.current?.hidden === true || !shownRef.current; },
      get label() { return registrationRef.current?.label; },
      get disabled() { return registrationRef.current?.disabled; },
      get actions() { return registrationRef.current?.actions; },
      get metadata() { return registrationRef.current?.metadata; },
      get getMetadata() { return registrationRef.current?.getMetadata; },
      get getDetail() { return registrationRef.current?.getDetail; },
    };
  }
  const nodeId = nodeIdRef.current;

  useEffect(() => {
    if (!registry || !nodeId) return;
    if (!registered) {
      registry.unregister(nodeId);
      return;
    }
    registry.register(nodeId, dynamicRegistrationRef.current!);
    return () => registry.unregister(nodeId);
  }, [nodeId, registered, registry]);

  return registry && registered ? nodeId : null;
}
