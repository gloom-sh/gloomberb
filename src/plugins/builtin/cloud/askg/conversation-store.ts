import type {
  ASKGConversationDetail,
  ASKGConversationSearchResult,
  ASKGConversationSummary,
  ASKGTransport,
} from "../../../../api-client/askg";
import type { PluginPersistence } from "../../../../types/plugin";
import { apiClient } from "../../../../api-client";
import { getVerifiedCloudSession, subscribeVerifiedCloudSession } from "../../../../api-client/verified-session";
import { logFailure } from "../../../../utils/log-failure";
import { readStoredPaneSidebarWidth } from "../../../../components/layout/pane/sidebar-metrics";
import { SidebarWidthSnapshotStore } from "../../shared/snapshot-store";

const WIDTH_STATE_KEY = "askg-sidebar-width";
const RAIL_WIDTH_STATE_KEY = "askg-rail-width";

interface ASKGConversationListSnapshot {
  conversations: ASKGConversationSummary[];
  loading: boolean;
  /** Set when the last refresh failed; the list keeps its previous rows. */
  error: string | null;
  loaded: boolean;
  /** Width in cells the person dragged the sidebar to; null follows the pane. */
  width: number | null;
  /** The Ask tab's rail has a width of its own: it is a page's column, not a pane's list. */
  railWidth: number | null;
}

const EMPTY: ASKGConversationListSnapshot = {
  conversations: [],
  loading: false,
  error: null,
  loaded: false,
  width: null,
  railWidth: null,
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "Conversations unavailable.";
}

/** How many transcripts stay in memory, so going back to one shows it without a round trip. */
const KEPT_TRANSCRIPTS = 12;

/** A transcript read with its panes is not the one read without them. */
const transcriptKey = (id: string, panes: boolean) => `${panes ? "p" : "t"}:${id}`;

/** Whether two reads of a conversation hold the same messages, so the one on screen can stay. */
export function sameTranscript(a: ASKGConversationDetail, b: ASKGConversationDetail): boolean {
  return a.messages.length === b.messages.length && JSON.stringify(a.messages) === JSON.stringify(b.messages);
}

/** The conversations the sidebar lists, and how wide it was dragged. */
class ASKGConversationListStore extends SidebarWidthSnapshotStore<ASKGConversationListSnapshot> {
  private session: { transport: ASKGTransport; signal: AbortSignal } | null = null;
  private inFlight: Promise<void> | null = null;
  private openConversationId: string | null = null;
  private readonly transcripts = new Map<string, ASKGConversationDetail>();
  private readonly transcriptReads = new Map<string, Promise<ASKGConversationDetail | null>>();

  constructor() {
    super(EMPTY, WIDTH_STATE_KEY);
  }

  attach(persistence: PluginPersistence): void {
    this.persistence = persistence;
    this.update({
      width: this.readPersistedWidth(persistence),
      railWidth: readStoredPaneSidebarWidth(persistence.getState(RAIL_WIDTH_STATE_KEY)),
    });
  }

  /** The rail's width: live while it is dragged, kept once the drag settles. */
  setRailWidth(railWidth: number, settled = false): void {
    if (this.snapshot.railWidth !== railWidth) this.update({ railWidth });
    if (settled) this.persistence?.setState(RAIL_WIDTH_STATE_KEY, railWidth);
  }

  setSession(transport: ASKGTransport, signal?: AbortSignal): void {
    this.session = signal ? { transport, signal } : null;
    this.inFlight = null;
    this.openConversationId = null;
    this.transcripts.clear();
    this.transcriptReads.clear();
    this.update({ ...EMPTY, width: this.snapshot.width, railWidth: this.snapshot.railWidth });
  }

  /** Reloads the list and returns nothing: a failure lands in `error`, and the rows already listed stay. */
  refresh(): void {
    this.refreshAndWait().catch(logFailure("cloud.askg.conversations", "Refresh the conversation list failed"));
  }

  /** The same reload for a caller that waits on it. */
  refreshAndWait(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const session = this.session;
    if (!session || session.signal.aborted) return Promise.resolve();
    this.update({ loading: true });
    const request = session.transport
      .listConversations({ signal: session.signal })
      .then((conversations) => {
        if (this.session !== session || session.signal.aborted) return;
        this.update({
          conversations,
          loading: false,
          error: null,
          loaded: true,
        });
      })
      .catch((error: unknown) => {
        if (this.session !== session || session.signal.aborted) return;
        // The rows already on screen are still the best answer available.
        this.update({ loading: false, error: describeError(error) });
      })
      .finally(() => {
        if (this.inFlight === request) this.inFlight = null;
      });
    this.inFlight = request;
    return request;
  }

  /** Reloads only once, for a pane that just mounted. */
  ensureLoaded(): void {
    if (this.snapshot.loaded || this.inFlight) return;
    this.refresh();
  }

  /** Queries server-side title and message text search when supported by the transport. */
  async search(query: string, signal?: AbortSignal): Promise<ASKGConversationSearchResult> {
    const session = this.session;
    if (!session || session.signal.aborted || !session.transport.searchConversations) {
      return { items: [], searched: false };
    }
    const combinedSignal = signal ? AbortSignal.any([session.signal, signal]) : session.signal;
    return session.transport.searchConversations(query, { signal: combinedSignal });
  }

  /** Plain text of any cached transcript for `id`, used for instant local search. */
  keptTranscriptText(id: string): string {
    if (!this.session || this.session.signal.aborted) return "";
    const detail = this.transcripts.get(transcriptKey(id, true))
      ?? this.transcripts.get(transcriptKey(id, false));
    if (!detail) return "";
    return detail.messages.map((message) => message.text).filter(Boolean).join("\n");
  }

  async rename(id: string, title: string | null): Promise<void> {
    const session = this.session;
    if (!session || session.signal.aborted) return;
    // Optimistic: the row reads as renamed while the request is open, and a
    // refusal is corrected by the refresh that follows.
    this.replace(id, (conversation) => ({ ...conversation, title }));
    try {
      const renamed = await session.transport.renameConversation(id, title, { signal: session.signal });
      if (this.session !== session || session.signal.aborted) return;
      if (renamed) this.replace(id, () => renamed);
      else this.remove(id);
    } catch (error) {
      if (this.session !== session || session.signal.aborted) return;
      this.update({ error: describeError(error) });
      this.refresh();
    }
  }

  async delete(id: string): Promise<void> {
    const session = this.session;
    if (!session || session.signal.aborted) return;
    if (this.openConversationId === id) this.openConversationId = null;
    this.forgetTranscript(id);
    const previous = this.snapshot.conversations;
    this.remove(id);
    try {
      await session.transport.deleteConversation(id, { signal: session.signal });
    } catch (error) {
      if (this.session !== session || session.signal.aborted) return;
      this.update({ conversations: previous, error: describeError(error) });
    }
  }

  /**
   * Folds a conversation the pane just learned about into the list without waiting for a round trip, so
   * a first question appears in the sidebar as soon as it is asked.
   */
  note(id: string, title: string | null, at = new Date().toISOString()): void {
    if (!this.session || this.session.signal.aborted) return;
    const existing = this.snapshot.conversations.some(
      (conversation) => conversation.id === id,
    );
    if (existing) {
      this.replace(id, (conversation) => (
        conversation.title ? conversation : { ...conversation, title }
      ));
      return;
    }
    this.update({
      conversations: [
        {
          id,
          title,
          messageCount: 0,
          lastMessageAt: at,
          createdAt: at,
          updatedAt: at,
        },
        ...this.snapshot.conversations,
      ],
    });
  }

  /** The conversation an Ask Gloom pane last showed. */
  rememberOpen(id: string | null): void {
    if (!this.session || this.session.signal.aborted) return;
    this.openConversationId = id;
  }

  rememberedOpen(): string | null {
    if (!this.session || this.session.signal.aborted) return null;
    const id = this.openConversationId;
    if (!id) return null;
    // A conversation deleted since is not brought back.
    if (this.snapshot.loaded && !this.snapshot.conversations.some((conversation) => conversation.id === id)) return null;
    return id;
  }

  /** The transcript last read for a conversation while it is still in memory: what a return to it shows at once. */
  keptTranscript(id: string, panes: boolean): ASKGConversationDetail | null {
    if (!this.session || this.session.signal.aborted) return null;
    const key = transcriptKey(id, panes);
    const kept = this.transcripts.get(key);
    if (!kept) return null;
    // The ones gone back to are the ones kept longest.
    this.transcripts.delete(key);
    this.transcripts.set(key, kept);
    return kept;
  }

  /**
   * Reads a transcript and keeps it. A read already out for the conversation is shared, so a row read ahead
   * under the pointer and pressed a moment later costs one request.
   */
  readTranscript(id: string, panes: boolean): Promise<ASKGConversationDetail | null> {
    const session = this.session;
    if (!session || session.signal.aborted) return Promise.reject(new Error("Conversations unavailable."));
    const key = transcriptKey(id, panes);
    const out = this.transcriptReads.get(key);
    if (out) return out;
    const read: Promise<ASKGConversationDetail | null> = session.transport
      .loadConversation(id, { panes, signal: session.signal })
      .then((detail) => {
        // A read a question has overtaken (`forgetTranscript`) is handed back and not kept.
        if (this.session !== session || this.transcriptReads.get(key) !== read) return detail;
        if (detail) this.keepTranscript(key, detail);
        else this.transcripts.delete(key);
        return detail;
      })
      .finally(() => {
        if (this.transcriptReads.get(key) === read) this.transcriptReads.delete(key);
      });
    this.transcriptReads.set(key, read);
    return read;
  }

  /** Reads a transcript the person is about to open, unless it is here. A read that fails says so when the row is pressed. */
  readAhead(id: string, panes: boolean): void {
    if (!this.session || this.session.signal.aborted || this.transcripts.has(transcriptKey(id, panes))) return;
    this.readTranscript(id, panes).catch(() => undefined);
  }

  /** Drops what is kept of a conversation: a question asked in it made that stale. */
  forgetTranscript(id: string): void {
    for (const panes of [true, false]) {
      const key = transcriptKey(id, panes);
      this.transcripts.delete(key);
      this.transcriptReads.delete(key);
    }
  }

  private keepTranscript(key: string, detail: ASKGConversationDetail): void {
    this.transcripts.delete(key);
    this.transcripts.set(key, detail);
    for (const oldest of this.transcripts.keys()) {
      if (this.transcripts.size <= KEPT_TRANSCRIPTS) break;
      this.transcripts.delete(oldest);
    }
  }

  private replace(
    id: string,
    patch: (conversation: ASKGConversationSummary) => ASKGConversationSummary,
  ): void {
    const conversations = this.snapshot.conversations.map((conversation) =>
      conversation.id === id ? patch(conversation) : conversation,
    );
    this.update({ conversations });
  }

  private remove(id: string): void {
    this.update({
      conversations: this.snapshot.conversations.filter(
        (conversation) => conversation.id !== id,
      ),
    });
  }
}

export const askgConversationListStore = new ASKGConversationListStore();

function updateConversationSession(): void {
  askgConversationListStore.setSession(apiClient.askg, getVerifiedCloudSession()?.signal);
}

subscribeVerifiedCloudSession(updateConversationSession);
updateConversationSession();

/** What a row with no title of its own is called. */
const UNTITLED_ASKG_CONVERSATION = "New conversation";

/** A conversation's name on one line, whatever line breaks the question it was named after had. */
export function askgConversationLabel(
  conversation: ASKGConversationSummary,
): string {
  return conversation.title?.replace(/\s+/g, " ").trim() || UNTITLED_ASKG_CONVERSATION;
}
