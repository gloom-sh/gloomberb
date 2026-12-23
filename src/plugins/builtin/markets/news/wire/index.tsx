import { newsLabel } from "./news-labels";
import type { PluginModule } from "../../../plugin-module";
import {
  BREAKING_NEWS_NOTIFICATIONS_ENABLED_KEY,
  breakingNewsSnoozeCommand,
  setupBreakingNewsNotifications,
} from "./breaking/notifications";
import {
  BREAKING_NEWS_MUTED_SECTORS_KEY,
  BREAKING_NEWS_SCOPE_KEY,
  breakingMutedSectorOptions,
  breakingScopeOptions,
} from "./breaking/filters";
import {
  addUserNewsFeed,
  getEnabledNewsFeeds,
  loadNewsFeedSettings,
  NEWS_FEED_CATEGORIES,
  saveNewsFeedSettings,
} from "./feed-config";
import { requestManageNewsFeedsDialog } from "./manage-feeds-dialog";
import { getSharedNewsService } from "../../../../../news/hooks";
import { IndustryPane, TOPIC_NEWS_TITLE } from "./industry-pane";
import { newsMuteSettingsDef } from "./mutes";
import { createNewsPresetPane } from "./news/preset-pane";
import { createNewsStoryPaneTemplate, NEWS_STORY_PANE_ID, NewsStoryPane } from "./news/pop-out";
import { createLoadedStorySearchProvider } from "./news/command-bar-search";
import { NEWS_INDUSTRY_CODES, NEWS_QUERY_PRESETS, parseNewsIndustryCode } from "../../../../../news/query-presets";
import { createRssNewsCapability } from "./rss/source";
import { rssCliCommand } from "./rss/cli";
import { getLanguage, t, tf } from "../../../../../i18n";
import { newsFeedHeadless } from "../headless";
import type { AppNotificationRequest, PaneDef } from "../../../../../types/plugin";
import { logFailure } from "../../../../../utils/log-failure";

const TopPane = createNewsPresetPane({
  paneKey: "top:curated",
  title: "Top News",
  query: NEWS_QUERY_PRESETS.top,
  // A story can merge several outlets, so one source name would misattribute it.
  // The rank orders the stories; the score behind it is not for reading.
  columns: ["rank", "time", "title", "tickers", "categories"],
  defaultSort: { columnId: "rank", direction: "desc" },
  emptyStateTitle: "No top stories yet",
  emptyStateHint: "Top stories appear when curated market sources publish them.",
});

const FeedPane = createNewsPresetPane({
  paneKey: "feed",
  title: "News Feed",
  query: NEWS_QUERY_PRESETS.feed,
  columns: ["time", "source", "title", "tickers", "categories", "sentiment"],
  defaultSort: { columnId: "time", direction: "desc" },
  emptyStateTitle: "No feed stories yet",
  emptyStateHint: "Run Add News Feed or Manage News Feeds to configure sources.",
  regionalFilter: true,
});

const BreakingPane = createNewsPresetPane({
  paneKey: "breaking",
  title: "Breaking news",
  query: NEWS_QUERY_PRESETS.breaking,
  // A story can merge several outlets, so one source name would misattribute it.
  columns: ["rank", "time", "title", "tickers", "categories", "importance"],
  defaultSort: { columnId: "rank", direction: "desc" },
  emptyStateTitle: "No breaking news",
  emptyStateHint: "Breaking stories appear when high-priority headlines arrive.",
});

let disposeBreakingNewsNotifications: (() => void) | null = null;

// A rendered news pane is a list of published stories, dated by its newest.
const NEWS_REPORT_FRESHNESS: PaneDef["reportFreshness"] = { status: "not-a-feed", basis: "published stories" };

let activeFeedConfigState: Parameters<typeof loadNewsFeedSettings>[0] | null = null;
let activeFeedNotify: ((notification: AppNotificationRequest) => void) | null = null;

function newsSettingsText(text: string): string {
  return getLanguage() === "zh-CN" ? t(text) : text;
}

function createNewsWirePanes(includeFeedManagement: boolean): PluginModule["panes"] {
  return [
    { id: "news-top", reportFreshness: NEWS_REPORT_FRESHNESS, name: "Top News", icon: "T", shareItem: { open: true }, component: TopPane, defaultPosition: "right", defaultMode: "floating", defaultFloatingSize: { width: 90, height: 30 } },
    {
      id: "news-feed",
      name: "News Feed",
      icon: "N",
      shareItem: { open: true },
      component: FeedPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 100, height: 35 },
      settings: (context) => {
        const base = newsMuteSettingsDef(context, "News Feed Settings");
        if (!includeFeedManagement || !activeFeedConfigState) return base;
        const configState = activeFeedConfigState;
        const notify = activeFeedNotify ?? undefined;
        return {
          ...base,
          fields: [
            {
              key: "rssSources",
              actionId: "rss-sources",
              label: newsSettingsText("RSS Sources"),
              description: newsSettingsText("Add, edit, toggle, or remove custom RSS sources."),
              type: "action",
              storage: "plugin",
              actionLabel: newsSettingsText("Open"),
              action: ({ close }) => {
                close();
                queueMicrotask(() => {
                  requestManageNewsFeedsDialog({ configState, notify });
                });
              },
            },
            ...base.fields,
          ],
        };
      },
    },
    {
      id: "news-industry",
      reportFreshness: NEWS_REPORT_FRESHNESS,
      name: TOPIC_NEWS_TITLE,
      icon: "S",
      shareItem: { open: true, argument: true },
      component: IndustryPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 100, height: 35 },
      settings: (context) => newsMuteSettingsDef(context, "Topic News Settings"),
    },
    {
      id: NEWS_STORY_PANE_ID,
      reportFreshness: NEWS_REPORT_FRESHNESS,
      reportArgument: { kind: "free-text", placeholder: "story id", description: "The id of the story to open.", identifier: true },
      name: "Story",
      icon: "A",
      shareItem: { open: true },
      component: NewsStoryPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 80, height: 24 },
    },
    {
      id: "news-breaking",
      reportFreshness: NEWS_REPORT_FRESHNESS,
      name: "Breaking News",
      icon: "!",
      shareItem: { open: true },
      component: BreakingPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 85, height: 20 },
      settings: () => {
        // The setting dialog draws TUI select labels without translating them, so zh-CN resolves them here.
        return {
          title: newsSettingsText("Breaking News Settings"),
          fields: [
            {
              key: BREAKING_NEWS_NOTIFICATIONS_ENABLED_KEY,
              label: newsSettingsText("Notifications"),
              description: newsSettingsText("Notify when new breaking stories arrive, even while this pane is closed."),
              type: "toggle",
              storage: "plugin",
            },
            {
              key: BREAKING_NEWS_SCOPE_KEY,
              label: newsSettingsText("Notify About"),
              description: newsSettingsText("Which breaking stories are worth interrupting you for."),
              type: "select",
              storage: "plugin",
              options: breakingScopeOptions(),
            },
            {
              key: BREAKING_NEWS_MUTED_SECTORS_KEY,
              label: newsSettingsText("Muted Sectors"),
              description: newsSettingsText("Never notify about stories confined to these sectors."),
              type: "multi-select",
              storage: "plugin",
              options: breakingMutedSectorOptions(),
            },
          ],
        };
      },
    },
  ];
}

const browserNewsWirePanes = createNewsWirePanes(false);
const newsWirePanes = createNewsWirePanes(true);

const newsWirePaneTemplates: PluginModule["paneTemplates"] = [
  { id: "news-top-pane", paneId: "news-top", label: "Top News", description: "Curated top market stories ranked by importance", keywords: ["top", "news", "headlines", "stories"], shortcut: { prefix: "TOP" } },
  // FH is the same combined latest feed, Gloom Cloud with your RSS feeds, so it opens this pane.
  { id: "news-feed-pane", paneId: "news-feed", label: "News Feed", description: "Chronological market news firehose", keywords: ["news", "feed", "firehose", "wire", "stream", "latest"], shortcut: { prefix: "N", aliases: ["FH"] }, headless: newsFeedHeadless },
  {
    id: "news-industry-pane",
    paneId: "news-industry",
    label: TOPIC_NEWS_TITLE,
    description: "Market news by topic code (MNA, CB, ENERGY, METALS, REG, CRYPTO, EARN, IPO) or sector, and public fund letters (LTR)",
    keywords: ["news", "industry", "sector", "topic", "ni", "mna", "central banks", "metals", "precious metals", "crypto", "ipo", "earnings", "regulation", "letters", "ltr", "fund letters", "investor letters"],
    shortcut: {
      prefix: "NI",
      argPlaceholder: "code",
      argKind: "text", argOnlySelects: true,
      argOptional: true,
      openWithoutArg: true,
      argOptions: () => NEWS_INDUSTRY_CODES
        .filter((entry) => entry.code !== "ALL")
        .map((entry) => ({ value: entry.code, label: newsLabel(entry.label) })),
    },
    // An unknown code still opens, on a body that lists the codes.
    createInstance: (_context, options) => {
      const input = options?.arg?.trim();
      const entry = parseNewsIndustryCode(input) ?? NEWS_INDUSTRY_CODES.find((topic) => newsLabel(topic.label) === input);
      const code = entry?.code ?? (input ? input.toUpperCase() : "ALL");
      return { title: code === "ALL" ? TOPIC_NEWS_TITLE : `NI ${code}`, params: { code } };
    },
  },
  { id: "news-breaking-pane", paneId: "news-breaking", label: "Breaking News", description: "Breaking and urgent market news", keywords: ["first", "breaking", "urgent", "alert", "flash"], shortcut: { prefix: "FIRST" } },
  createNewsStoryPaneTemplate(),
];

/**
 * The wire panes on Gloom Cloud news alone. The hosted browser cannot fetch
 * RSS feeds itself, so it gets the panes without the feed source and its
 * command; a shared wire pane still opens there on the same story.
 */
export const browserNewsWireModule: PluginModule = {
  panes: browserNewsWirePanes,
  paneTemplates: newsWirePaneTemplates,
  setup(ctx) {
    ctx.registerCommand(breakingNewsSnoozeCommand(ctx));
    ctx.registerCommandBarSearchProvider(createLoadedStorySearchProvider(ctx));
    disposeBreakingNewsNotifications = setupBreakingNewsNotifications(ctx);
  },
  dispose() {
    disposeBreakingNewsNotifications?.();
    disposeBreakingNewsNotifications = null;
  },
};

export const newsWireModule: PluginModule = {
  panes: newsWirePanes,
  paneTemplates: newsWirePaneTemplates,
  cliCommands: [rssCliCommand],
  setup(ctx) {
    activeFeedConfigState = ctx.configState;
    activeFeedNotify = ctx.notify;
    const initialSettings = loadNewsFeedSettings(ctx.configState);
    if (initialSettings.needsMigration) {
      void saveNewsFeedSettings(ctx.configState, initialSettings)
        .catch(logFailure("news.feed-config", "Migrate news feed settings failed"));
    }

    const source = createRssNewsCapability(
      () => {
        const settings = loadNewsFeedSettings(ctx.configState);
        return { feeds: getEnabledNewsFeeds(settings), error: settings.error };
      },
      { persistence: ctx.persistence },
    );
    ctx.registerCapability(source);

    const categoryOptions = NEWS_FEED_CATEGORIES.map((option) => ({
      value: option.value,
      label: option.label,
      translation: "news" as const,
    }));
    ctx.registerCommand({
      id: "add-news-feed",
      label: "Add News Feed",
      keywords: ["news", "rss", "feed", "add", "source"],
      category: "config",
      description: "Add a custom RSS news feed",
      wizardLayout: "form",
      wizard: [
        { key: "url", label: "Feed URL", type: "text", placeholder: "https://example.com/rss" },
        { key: "name", label: "Feed Name", type: "text", placeholder: "My Feed" },
        {
          key: "category",
          label: "Category",
          type: "select",
          options: categoryOptions,
        },
      ],
      async execute(values) {
        const url = values?.url?.trim();
        const name = values?.name?.trim();
        const category = values?.category ?? "general";
        if (!url || !name) return;

        const feed = await addUserNewsFeed(ctx.configState, { url, name, category });
        getSharedNewsService()?.reloadFeed("latest");
        ctx.notify({
          body: tf("Added news feed: {name}", { name: feed.name }),
          type: "success",
        });
      },
    });

    ctx.registerCommand({
      id: "manage-news-feeds",
      label: "Manage News Feeds",
      keywords: ["news", "rss", "feed", "feeds", "manage", "edit", "delete", "remove", "disable", "enable", "sources", "default"],
      category: "config",
      description: "List, enable, disable, edit, or delete RSS news feeds",
      // Opening the manager is non-destructive; deleting a feed confirms inside the dialog.
      confirm: () => null,
      execute() {
        if (!requestManageNewsFeedsDialog({ configState: ctx.configState, notify: ctx.notify })) {
          ctx.notify({
            body: getLanguage() === "zh-CN"
              ? t("News feed settings are not available right now.")
              : "News feed settings are not available right now.",
            type: "error",
          });
        }
      },
    });

    ctx.registerCommand(breakingNewsSnoozeCommand(ctx));
    ctx.registerCommandBarSearchProvider(createLoadedStorySearchProvider(ctx));
    disposeBreakingNewsNotifications = setupBreakingNewsNotifications(ctx);
  },
  dispose() {
    activeFeedConfigState = null;
    activeFeedNotify = null;
    disposeBreakingNewsNotifications?.();
    disposeBreakingNewsNotifications = null;
  },
};
