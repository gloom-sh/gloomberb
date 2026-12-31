import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { apiClient } from "../api-client";
import { useAppLanguage } from "../i18n/react";
import { usePaneVisible } from "../state/app/activity";
import { cloudNewsSession } from "./cloud-session";
import { isCloudStory } from "./story-id";
import type { NewsArticle } from "./types";

// Nothing from this cache goes back into sorting, deduplication, saved panes or alerts.
// Key by the exact original field, including for corrections with unchanged timestamps.
const cache = new Map<string, string>();
const requests = new Map<string, Promise<void>>();

function load(scope: string, lang: string, ids: string[], detail: boolean) {
  const key = JSON.stringify([scope, ids, detail]);
  const pending = requests.get(key);
  if (pending) return pending;
  const promise = apiClient.getCloudNewsTranslations(ids, lang, detail).then((reply) => {
    if (reply.lang !== lang || !Array.isArray(reply.translations)) return;
    for (const { source, text } of reply.translations) {
      if (typeof source !== "string" || typeof text !== "string" || !text.trim()) continue;
      if (cache.size >= 2000) cache.delete(cache.keys().next().value!);
      cache.set(scope + source, text);
    }
  }).catch(() => {
    // Older servers, Cloud off and failed reads all leave the original on screen.
  }).finally(() => requests.delete(key));
  requests.set(key, promise);
  return promise;
}

export function useNewsDisplay(articles: NewsArticle[], detail = false) {
  const lang = useAppLanguage();
  const visible = usePaneVisible();
  const session = useSyncExternalStore(cloudNewsSession.subscribe, cloudNewsSession.key, cloudNewsSession.key);
  const scope = JSON.stringify([session, lang]);
  const [revision, refresh] = useState(0);
  // The viewport is already filtered and sorted. Ignore background panes,
  // scrolling through a row and feed polls that returned unchanged text.
  const version = visible && lang !== "en" ? JSON.stringify(articles.filter(isCloudStory).map(a =>
    detail ? [a.id, a.title, a.summary, a.keyFacts, a.items?.slice(0, 4).map(i => [i.title, i.summary])] : [a.id, a.title],
  )) : "";
  useEffect(() => {
    if (!version) return;
    let active = true;
    const rows = JSON.parse(version) as [string, ...unknown[]][];
    const update = async () => {
      const ids = rows.filter(([, ...fields]) => fields.flat(2).some(value =>
        typeof value === "string" && value && !cache.has(scope + value),
      )).map(([id]) => id);
      for (let offset = 0; active && offset < ids.length; offset += 24) {
        await load(scope, lang, ids.slice(offset, offset + 24), detail);
        if (active) refresh(n => n + 1);
      }
    };
    const timer = setTimeout(() => { void update(); }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [scope, lang, version, detail]);

  return useCallback((article: NewsArticle): NewsArticle => {
    if (lang === "en" || !isCloudStory(article)) return article;
    const text = (source: string) => cache.get(scope + source) ?? source;
    const title = text(article.title);
    if (!detail) return title === article.title ? article : { ...article, title };
    return {
      ...article, title,
      summary: article.summary && text(article.summary),
      keyFacts: article.keyFacts?.map(text),
      items: article.items?.map(item => ({ ...item, title: text(item.title), summary: item.summary && text(item.summary) })),
    };
  }, [scope, lang, revision, detail]);
}
