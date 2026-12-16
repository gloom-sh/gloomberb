import { useCallback, useMemo } from "react";
import { t } from "../../../../../../i18n";
import { useAppLanguage } from "../../../../../../i18n/react";
import { usePaneFooter, useQueryBarSearch } from "../../../../../../components";
import { useDebouncedPluginPaneState, usePluginPaneState } from "../../../../../runtime";
import type { NewsArticle } from "../../../../../../news/types";
import { filterNewsArticles } from "../filter-articles";

type ListPosition = { list: string; query: string; index: number };

export function useNewsListSearch<T extends NewsArticle>(articles: readonly T[], paneKey: string, list = paneKey) {
  const language = useAppLanguage();
  const searchKey = list === paneKey ? `${paneKey}:search` : `${paneKey}:search:${list}`;
  const [searchQuery, setSearchQuery] = usePluginPaneState(searchKey, "");
  const [position, setPosition] = useDebouncedPluginPaneState<ListPosition | null>(`${paneKey}:scroll`, null);
  const initialScrollIndex = position?.list === list && position.query === searchQuery ? position.index : null;
  const onVisibleRangeChange = useCallback(({ start, end }: { start: number; end: number }) => {
    if (end <= start) return;
    setPosition((current) => current?.list === list && current.query === searchQuery && current.index === start
      ? current : { list, query: searchQuery, index: start });
  }, [list, searchQuery, setPosition]);
  const { active, focus, blur, searchProps } = useQueryBarSearch();
  const filteredArticles = useMemo(
    () => filterNewsArticles(articles, searchQuery),
    [articles, searchQuery, language],
  );

  return {
    searchQuery,
    searchFocused: active,
    filteredArticles,
    focusSearch: focus,
    blurSearch: blur,
    // The filter only covers loaded stories. Scrolling fetches older ones.
    searchProps: { ...searchProps, placeholder: [t("filter loaded stories"), t("filter stories")] },
    setSearchQuery,
    initialScrollIndex,
    onVisibleRangeChange,
    visibleRangeKey: JSON.stringify([list, searchQuery]),
  };
}

export function useNewsListSearchHint(registrationId: string, visible: boolean, onPress: () => void) {
  const language = useAppLanguage();
  usePaneFooter(`${registrationId}:search`, () => (
    visible
      ? { hints: [{ id: "search", key: "/", label: language === "en" ? "search" : t("Search"), onPress }] }
      : null
  ), [language, onPress, registrationId, visible]);
}
