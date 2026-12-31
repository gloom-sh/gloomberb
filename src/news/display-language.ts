import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { apiClient } from "../api-client";
import { useAppLanguage } from "../i18n/react";
import { logFailure } from "../utils/log-failure";
import { usePaneVisible } from "../state/app/activity";
import { cloudNewsSession } from "./cloud-session";
import { cloudStoryOrigin } from "./story-id";
import type { NewsArticle } from "./types";

// Nothing from this cache goes back into sorting, deduplication, saved panes or alerts.
// Key by the exact original field, including for corrections with unchanged timestamps.
const cache = new Map<string, string>();
type Row = { id: string; feed?: "breaking" | "top"; topSpare?: boolean; fields: string[] };

function visibleRows(articles: NewsArticle[], detail: boolean): Row[] {
  return articles.flatMap(article => {
    const origin = cloudStoryOrigin(article);
    if (!origin) return [];
    const fields = [article.title];
    if (detail) {
      if (article.summary) fields.push(article.summary);
      fields.push(...article.keyFacts ?? []);
      for (const item of article.items?.slice(0, 4) ?? []) {
        fields.push(item.title);
        if (item.summary) fields.push(item.summary);
      }
    }
    return [{ id: article.id, feed: origin.feed, topSpare: origin.topSpare, fields }];
  });
}

async function load(scope: string, lang: string, rows: Row[], detail: boolean) {
  try {
    const spares = rows.filter(row => row.topSpare).map(row => row.id);
    const reply = await apiClient.getCloudNewsTranslations(rows.map(row => row.id), lang, detail, rows[0]?.feed, spares);
    if (reply.lang !== lang || !Array.isArray(reply.translations)) return;
    const originals = new Set(rows.flatMap(row => row.fields));
    for (const { source, text } of reply.translations) {
      if (!originals.has(source) || typeof text !== "string" || !text.trim()) continue;
      if (cache.size >= 2000) cache.delete(cache.keys().next().value!);
      cache.set(scope + source, text);
    }
    return reply.pending;
  } catch (error) {
    // Older servers, Cloud off and failed reads all leave the original on screen.
    logFailure("news.display", "News translation unavailable")(error);
  }
}

export function useNewsDisplay(articles: NewsArticle[], detail = false) {
  const lang = useAppLanguage();
  const visible = usePaneVisible();
  const session = useSyncExternalStore(cloudNewsSession.subscribe, cloudNewsSession.key, cloudNewsSession.key);
  const scope = JSON.stringify([session, lang]);
  const [revision, refresh] = useState(0);
  // Wait for scrolling to settle. A poll with unchanged text doesn't restart a read.
  const rows = visible && lang !== "en" ? visibleRows(articles, detail) : [];
  const version = JSON.stringify(rows);
  useEffect(() => {
    if (!rows.length) return;
    let active = true;
    // A different reader may already be filling these misses. Check once
    // more for the shared result, only while the same rows remain in view.
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (delay: number, retry: boolean) => {
      timer = setTimeout(() => {
        void update(retry).catch(logFailure("news.display", "News language update failed"));
      }, delay);
    };
    const update = async (retry: boolean) => {
      let pending = false;
      const missing = rows.filter(row => row.fields.some(value => !cache.has(scope + value)));
      for (let offset = 0; active && offset < missing.length; offset += 24) {
        if (await load(scope, lang, missing.slice(offset, offset + 24), detail)) pending = true;
        if (active) refresh(n => n + 1);
      }
      if (active && pending && !retry) schedule(12_000, true);
    };
    schedule(150, false);
    return () => { active = false; clearTimeout(timer); };
  }, [scope, lang, version, detail]);

  return useCallback((article: NewsArticle): NewsArticle => {
    if (lang === "en" || !cloudStoryOrigin(article)) return article;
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
