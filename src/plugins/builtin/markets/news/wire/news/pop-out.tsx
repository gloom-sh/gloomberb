import { newsLabel } from "../news-labels";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { NewsArticle } from "../../../../../../news/types";
import { mergeNewsArticle } from "../../../../../../news/news-model";
import { useLoadNewsStory } from "../../../../../../news/hooks";
import { PaneStatusBody } from "../../../../../../components";
import { usePaneInstance } from "../../../../../../state/app/context";
import type { PaneProps, PaneTemplateCreateOptions, PaneTemplateDef } from "../../../../../../types/plugin";
import { usePluginAppActions } from "../../../../../runtime";
import { usePersistedStory } from "../persisted-articles";
import { storyIdMatches } from "../../../../../../news/story-id";
import { useRemoteUiNode } from "../../../../../../remote/semantic-tree";
import { NewsDetailView } from "./detail-view";
import { useNewsArticleFooter } from "./footer";
import { storyPageExtras } from "./story-evidence";

export const NEWS_STORY_PANE_ID = "news-story";
const NEWS_STORY_TEMPLATE_ID = "news-story-pane";
const NO_STORY: NewsArticle[] = [];
const STORY_DETAIL_UNAVAILABLE = "Story detail unavailable.";

/** Stories on their way from a list to the pane just opened for them. */
const MAX_HANDED_OFF_STORIES = 20;
const handedOffStories = new Map<string, NewsArticle>();

function handOffNewsStory(article: NewsArticle): void {
  handedOffStories.delete(article.id);
  handedOffStories.set(article.id, article);
  for (const id of handedOffStories.keys()) {
    if (handedOffStories.size <= MAX_HANDED_OFF_STORIES) break;
    handedOffStories.delete(id);
  }
}

function handedOffStory(articleId: string): NewsArticle | null {
  if (!articleId) return null;
  const exact = handedOffStories.get(articleId);
  if (exact) return exact;
  // A pane opened by a short id (`fn news-story-pane 6067684e`) takes the story whose id starts with it.
  for (const [id, article] of handedOffStories) if (storyIdMatches(id, articleId)) return article;
  return null;
}

export const openNewsStoryPane = (
  article: NewsArticle,
  createPaneFromTemplate: (templateId: string, options?: PaneTemplateCreateOptions) => void,
): void => {
  handOffNewsStory(article);
  createPaneFromTemplate(NEWS_STORY_TEMPLATE_ID, {
    arg: article.id,
    values: { title: article.title },
  });
};

export function usePopOutNewsArticle(onReturnedToList?: () => void) {
  const { createPaneFromTemplate } = usePluginAppActions();

  return useCallback((article: NewsArticle | null | undefined) => {
    if (!article) return;
    openNewsStoryPane(article, createPaneFromTemplate);
    onReturnedToList?.();
  }, [createPaneFromTemplate, onReturnedToList]);
}

export function createNewsStoryPaneTemplate(): PaneTemplateDef {
  return {
    id: NEWS_STORY_TEMPLATE_ID,
    paneId: NEWS_STORY_PANE_ID,
    label: "Story",
    description: "One news story in its own pane.",
    canCreate: (_context, options) => !!options?.arg?.trim(),
    createInstance: (_context, options) => {
      const articleId = options?.arg?.trim() ?? "";
      if (!articleId) return null;
      const title = options?.values?.title?.trim();
      return {
        ...(title ? { title } : {}),
        params: { articleId },
        placement: "floating",
      };
    },
  };
}

export function NewsStoryPane({ focused, width }: PaneProps) {
  const instance = usePaneInstance();
  const articleId = instance?.params?.articleId ?? "";
  const loadNewsStory = useLoadNewsStory();
  const [loaded, setLoaded] = useState<NewsArticle | null>(() => handedOffStory(articleId));
  // The pane keeps a copy of its story, so a relaunch or a shared layout shows
  // it at once, including a story from an RSS feed that cannot be fetched by id.
  // A story opened by its short id (`fn news-story-pane 6067684e`) is the one whose id starts with it.
  const story = useMemo(() => (loaded && storyIdMatches(loaded.id, articleId) ? [loaded] : NO_STORY), [articleId, loaded]);
  const kept = usePersistedStory(story);
  const article = kept.find((entry) => storyIdMatches(entry.id, articleId)) ?? null;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    if (!articleId) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void loadNewsStory(articleId)
      .then((story) => {
        if (!active) return;
        if (story) {
          setLoaded((current) => (current?.id === story.id ? mergeNewsArticle(current, story) : story));
        } else {
          setError(STORY_DETAIL_UNAVAILABLE);
        }
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : STORY_DETAIL_UNAVAILABLE);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [articleId, loadNewsStory]);

  // A story already on screen stays readable when the refresh fails.
  useNewsArticleFooter({
    registrationId: "news-story",
    focused,
    article,
    loading: loading && !article,
    error: article ? null : error,
  });

  // A pane opened by id is titled Story: its page prints the headline, and a report of it the link the footer opens.
  const extras = article ? storyPageExtras(article, instance?.title) : null;
  useRemoteUiNode(extras?.link ? {
    role: "report-notice",
    label: "Story link",
    getMetadata: () => ({ text: extras.link, key: "url", value: article?.url }),
  } : null);

  if (!articleId) {
    return (
      <PaneStatusBody
        empty
        subject={newsLabel("Story")}
        emptyTitle={newsLabel("No story open.")}
        emptyMessage={newsLabel("Open one from a news list.")}
      />
    );
  }
  if (!article) {
    return (
      <PaneStatusBody
        loading={loading}
        error={error}
        empty={!loading && !error}
        subject={newsLabel("Story")}
        emptyTitle={newsLabel("Story unavailable.")}
        emptyMessage={newsLabel("Open it again from the list.")}
      />
    );
  }
  return (
    <NewsDetailView
      item={article}
      focused={focused}
      width={width}
      showTitle={extras?.headline === true}
    />
  );
}
