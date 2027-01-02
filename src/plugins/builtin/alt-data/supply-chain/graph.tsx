import { useEffect, useMemo, useRef, useState } from "react";
import { navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import { ActionRow, Badge, Button, Icon, usePaneStatusFooter } from "../../../../components";
import { Box, ChartSurface, ScrollBox, Span, Text, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import type { ChartVectorShape } from "../../../../ui/host";
import type { GraphPath, GraphPayload } from "../../../../api-client/supply-chain-graph";
import type { SupplyEntity, SupplyRole } from "../../../../api-client/supply-chain";
import { useThemeColors } from "../../../../theme/theme-context";
import { useSelectionFill } from "../../../../components/ui/selection-fill";
import { useShortcut } from "../../../../react/input";
import { useScrollBoxLayout } from "../../../../components/use-scrollbox-layout";
import { isPlainKey } from "../../../../utils/keyboard";
import { displayWidth } from "../../../../utils/format";
import { ClippedText } from "../../../../components/ui/display";
import { cardSurfaceStyle } from "../../../../components/ui/card";
import { useStaticChartBitmapSize } from "../../../../components/chart/composite/bitmap";
import { drawLine, fillOpaque, parseHex } from "../../../../components/chart/native/raster/primitives";
import { entityLabel, entityTicker, graphNodes, lockedGroups, relatedPartyLink, supplyDisplayName } from "./graph-model";
import { counterpartyLabel, counterpartyLabelEnd, ROLE_COLORS } from "./model";
import { blendHex } from "../../../../theme/colors";

export function SupplyGraph({ data, width, height, focused, selectedId, selectedPath, collapsed, onSelect, onActivate, onUpgrade, onVisible }: {
  data: GraphPayload; width: number; height: number; focused: boolean; selectedId: string | null; selectedPath: GraphPath | null;
  collapsed: string[]; onSelect: (id: string) => void; onActivate: (entity: SupplyEntity) => void; onUpgrade: () => void; onVisible: (ids: string[]) => void;
}) {
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const colors = useThemeColors(), desktop = !!useUiCapabilities().nativePaneChrome;
  // The chosen card is the graph's cursor: quieter while the pane does not have the keys.
  const selectionFill = useSelectionFill();
  const chosenText = (own: string) => (selectionFill.lit ? colors.selectedText : selectionFill.ink(own));
  const nodes = useMemo(() => graphNodes(data, collapsed, selectedPath), [data, collapsed, selectedPath]);
  const [pages, setPages] = useState<Record<number, number>>({});
  useEffect(() => setPages({}), [data]);
  const plotHeight = Math.max(6, height - 1);
  const groups = lockedGroups(data, nodes, plotHeight);
  const columns = [...new Set([...nodes, ...groups].map(node => node.column))].sort((a, b) => a - b);
  const cellWidth = Math.max(20, Math.floor(width / Math.max(columns.length, 1)));
  const plotWidth = Math.max(width, columns.length * cellWidth);
  const preview = data.access === "preview";
  const fits = preview && columns.every(column => nodes.filter(node => node.column === column).length * 3 <= plotHeight);
  const capacity = Math.max(1, Math.floor((plotHeight - (fits ? 0 : 3)) / 3));
  const visible = columns.flatMap(column => {
    const peers = nodes.filter(node => node.column === column), start = ((pages[column] ?? 0) * capacity) % Math.max(1, peers.length);
    const page = peers.slice(start, start + capacity);
    const required = peers.find(node => selectedPath?.nodeIds.includes(node.entity.id));
    if (required && !page.includes(required)) page[page.length - 1] = required;
    return page;
  });
  // Keep the keyboard order and the drawn order together, with each trade
  // group immediately below the named companies in its lane.
  const cards = [
    ...visible.map(node => ({ id: node.entity.id, column: node.column, order: node.related ? 2 : 0, node })),
    ...groups.map(group => ({ ...group, order: group.role === "other" ? 3 : 1 })),
  ].sort((a, b) => a.column - b.column || a.order - b.order);
  const positioned = cards.map(card => {
    const peers = cards.filter(peer => peer.column === card.column), index = peers.indexOf(card);
    const top = fits ? 1 + Math.floor((plotHeight - peers.length * 3) / 2)
      : peers.length === 1 ? 2 + Math.floor((plotHeight - 5) / 2) : 2;
    return { ...card, x: columns.indexOf(card.column) * cellWidth + 1, y: top + index * 3 };
  });
  const positions = new Map(positioned.map(card => [card.id, card]));
  const revealSelected = () => {
    const scroll = scrollRef.current, selected = positions.get(selectedId ?? data.entity?.id ?? "");
    if (!scroll || !selected) return;
    const viewportWidth = scroll.viewport?.width ?? width;
    const left = scroll.scrollLeft ?? 0;
    // A wide network opens with the focus between its direct suppliers and customers.
    if (!selectedId) scroll.scrollLeft = Math.max(0, selected.x - 1 - Math.floor((viewportWidth - cellWidth) / 2));
    else if (selected.x < left) scroll.scrollLeft = Math.max(0, selected.x - 1);
    else if (selected.x + cellWidth > left + viewportWidth) scroll.scrollLeft = selected.x + cellWidth - viewportWidth;
  };
  useEffect(revealSelected, [selectedId, data, cellWidth, width]);
  useScrollBoxLayout(scrollRef, revealSelected);
  const pathLinks = new Set(selectedPath?.linkIds ?? []);
  const connector = (id: string, from: typeof positioned[number], to: typeof positioned[number], color: string, strokeWidth: number): ChartVectorShape => {
    const left = from.x <= to.x ? from : to, right = from.x <= to.x ? to : from;
    const start = left.x + cellWidth - 3, end = right.x;
    return { id, color, strokeWidth,
      points: Array.from({ length: 33 }, (_, i) => { const t = i / 32, smooth = t * t * (3 - 2 * t); return { x: (start + (end - start) * t) / plotWidth, y: (left.y + 1 + (right.y - left.y) * smooth) / plotHeight }; }) };
  };
  const vectors = data.links.flatMap(link => {
    const from = positions.get(link.from), to = positions.get(link.to);
    if (!from || !to) return [];
    const highlighted = pathLinks.has(link.id);
    const tone = ROLE_COLORS[link.relationship === "commerce" ? (Math.min(from.column, to.column) < 0 ? "supplier" : "customer") : link.relationship];
    const opacity = selectedPath && !highlighted ? .15 : Math.max(.28, link.confidence);
    return [connector(link.id, from, to, blendHex(colors.bg, tone, opacity), highlighted ? 3 : 1.2)];
  });
  const visibleIds = vectors.map(vector => vector.id).join("\n");
  const focus = positions.get(data.entity?.id ?? "");
  const groupColor = (role: typeof groups[number]["role"]) => role === "other" ? colors.textMuted : ROLE_COLORS[role];
  if (focus) for (const group of groups) {
    vectors.push(connector(group.id, focus, positions.get(group.id)!, blendHex(colors.bg, groupColor(group.role), selectedId === group.id ? .9 : .45), 1.2));
  }
  useEffect(() => { onVisible(visibleIds ? visibleIds.split("\n") : []); }, [visibleIds, onVisible]);
  const bitmapSize = useStaticChartBitmapSize(plotWidth, plotHeight);
  const vectorKey = JSON.stringify(vectors);
  const bitmap = useMemo(() => {
    if (desktop || !bitmapSize) return null;
    const { pixelWidth: w, pixelHeight: h } = bitmapSize;
    const pixels = new Uint8Array(w * h * 4); fillOpaque(pixels, parseHex(colors.bg));
    for (const vector of vectors) for (let i = 1; i < vector.points.length; i++) {
      const a = vector.points[i - 1]!, b = vector.points[i]!;
      drawLine(pixels, w, h, a.x * w, a.y * h, b.x * w, b.y * h, parseHex(vector.color), vector.strokeWidth ?? 1);
    }
    return { width: w, height: h, pixels };
  }, [desktop, bitmapSize, vectorKey, colors.bg]);
  const fallback = useMemo(() => {
    if (desktop) return [];
    const grid = Array.from({ length: plotHeight }, () => Array.from({ length: plotWidth }, () => ({ mask: 0, color: colors.textDim })));
    const bits = [[1, 8], [2, 16], [4, 32], [64, 128]];
    for (const vector of vectors) for (let p = 1; p < vector.points.length; p++) {
      const a = vector.points[p - 1]!, b = vector.points[p]!;
      const steps = Math.ceil(Math.max(Math.abs(b.x - a.x) * plotWidth * 2, Math.abs(b.y - a.y) * plotHeight * 4)) + 1;
      for (let i = 0; i <= steps; i++) {
        const px = Math.floor((a.x + (b.x - a.x) * i / steps) * plotWidth * 2), py = Math.floor((a.y + (b.y - a.y) * i / steps) * plotHeight * 4);
        const cell = grid[Math.floor(py / 4)]?.[Math.floor(px / 2)];
        if (cell && px >= 0 && py >= 0) { cell.mask |= bits[py % 4]![px % 2]!; cell.color = vector.color; }
      }
    }
    return grid.map(line => {
      const spans: { text: string; color: string }[] = [];
      for (const cell of line) { const char = cell.mask ? String.fromCharCode(0x2800 + cell.mask) : " "; if (spans.at(-1)?.color === cell.color) spans.at(-1)!.text += char; else spans.push({ text: char, color: cell.color }); }
      return spans;
    });
  }, [desktop, plotHeight, plotWidth, vectorKey, colors.textDim]);
  const pageColumn = positions.get(selectedId ?? "")?.column ?? columns.find(column => nodes.filter(node => node.column === column).length > capacity);
  const pageCount = pageColumn === undefined ? 1 : Math.ceil(nodes.filter(node => node.column === pageColumn).length / capacity);
  const advancePage = (column: number, delta: number) => {
    const peers = nodes.filter(node => node.column === column), count = Math.ceil(peers.length / capacity);
    const next = ((pages[column] ?? 0) + delta + count) % count;
    setPages(old => ({ ...old, [column]: next }));
    if (peers[next * capacity]) onSelect(peers[next * capacity]!.entity.id);
  };
  const page = (delta: number) => { if (pageColumn !== undefined) advancePage(pageColumn, delta); };
  const bindings = useKeybindings();
  usePaneStatusFooter({ registrationId: "supply-graph:paging", enabled: focused && pageCount > 1, hints: [
    { id: "previous-layer-page", key: navigationKeyLabel(bindings, "prev-item") ?? "", navigationAction: "prev-item", label: "previous companies", onPress: () => page(-1) },
    { id: "next-layer-page", key: navigationKeyLabel(bindings, "next-item") ?? "", navigationAction: "next-item", label: "next companies", onPress: () => page(1) },
  ] });
  useShortcut(event => {
    if (!focused || event.defaultPrevented || !cards.length) return;
    const index = Math.max(0, cards.findIndex(card => card.id === selectedId));
    if (isPlainKey(event, "j", "down", "k", "up")) onSelect(cards[(index + (isPlainKey(event, "j", "down") ? 1 : -1) + cards.length) % cards.length]!.id);
    else if (isPlainKey(event, "return", "enter")) {
      const card = cards[index]!;
      if ("node" in card) onActivate(card.node.entity);
      else onUpgrade();
    } else return;
    event.preventDefault(); event.stopPropagation();
  });
  return <ScrollBox ref={scrollRef} width={width} height={height} flexGrow={1} flexBasis={0} minHeight={0} scrollX scrollY focusable={false}>
    <Box width={plotWidth} height={plotHeight} flexShrink={0} position="relative">
      <ChartSurface width={plotWidth} height={plotHeight} position="absolute" top={0} left={0} vectors={desktop ? vectors : undefined} bitmap={bitmap} aria-label="Supply chain multi-hop graph">
        {!desktop ? fallback.map((spans, y) => <Text key={y}>{spans.map((span, i) => <Span key={i} fg={span.color}>{span.text}</Span>)}</Text>) : null}
      </ChartSurface>
      {columns.map((column, index) => <Box key={column} position="absolute" top={0} left={index * cellWidth + 1} width={cellWidth - 2}><Text fg={column < 0 ? ROLE_COLORS.supplier : column > 0 ? ROLE_COLORS.customer : colors.textMuted}>{column < 0 ? `${-column} HOP${column === -1 ? "" : "S"}` : column > 0 ? `${column} HOP${column === 1 ? "" : "S"}` : "FOCUS"}</Text></Box>)}
      {columns.map((column, index) => {
        const count = nodes.filter(node => node.column === column).length;
        return count > capacity ? <Box key={`page:${column}`} position="absolute" top={plotHeight - 1} left={index * cellWidth + 1} width={cellWidth - 2}><ActionRow label="Next companies" onPress={() => advancePage(column, 1)} /></Box> : null;
      })}
      {positioned.map(card => {
        const active = card.id === selectedId;
        if (!("node" in card)) {
          const accent = groupColor(card.role);
          return <Box key={card.id} position="absolute" left={card.x} top={card.y} width={cellWidth - 3} height={2} zIndex={10} overflow="hidden"
            backgroundColor={desktop ? undefined : active ? selectionFill.bg : colors.panel}
            style={desktop ? { ...cardSurfaceStyle({ selected: active, padding: "0 var(--gloom-space-sm)" }), cursor: "pointer" } : undefined}
            onMouseOver={() => onSelect(card.id)} data-gloom-role="supply-graph-locked">
            <Button label={`${card.label} · View with Pro`} variant="plain" compact flush stopPropagation height={2} width={cellWidth - (desktop ? 5 : 3)} onPress={onUpgrade}>
              <Box flexDirection="column" alignItems="center" width="100%">
                <Text fg={active && !desktop ? chosenText(accent) : accent} attributes={TextAttributes.BOLD}>{card.label}</Text>
                <Box flexDirection="row" alignItems="center" height={1} gap={1}>
                  <Icon name="lock" size={11} color={desktop ? "var(--gloom-locked)" : colors.textDim} />
                  <Text fg={active && !desktop ? chosenText(colors.textDim) : colors.textDim}>View with Pro</Text>
                </Box>
              </Box>
            </Button>
          </Box>;
        }
        const { node } = card;
        const relationship = data.links.find(link => node.path?.linkIds.includes(link.id) && link.relationship !== "commerce")?.relationship;
        const role: SupplyRole | null = !node.hops ? null : node.related && relationship && relationship !== "commerce" ? relationship : node.column < 0 ? "supplier" : "customer";
        const accent = role ? ROLE_COLORS[role] : colors.textMuted;
        const company = !node.entity.aggregate && !node.entity.anonymous;
        const kind = node.entity.aggregate ? "group" : node.entity.anonymous ? "undisclosed" : null;
        const inner = cellWidth - 5;
        const ticker = entityTicker(node.entity);
        const tickerWidth = ticker ? displayWidth(ticker) + 3 : 0;
        const showTicker = company && tickerWidth > 0 && inner >= tickerWidth + 5;
        const prefix = collapsed.includes(node.entity.id) ? "+ " : "";
        // An undisclosed customer or a cohort reads as the table and the flow name it ("Customer 1"), its letter or number kept.
        const label = company ? null : { counterparty: node.entity, pctBasis: null };
        const companyName = supplyDisplayName(node.entity.name);
        const name = prefix + (showTicker ? companyName : label ? counterpartyLabel(label) : entityLabel(node.entity));
        const nameWidth = inner - (showTicker ? tickerWidth : 0);
        // A related-party trade with the company before it on the path reads as one, never as a plain supplier or customer.
        const link = node.path ? data.links.find(entry => entry.id === node.path!.linkIds.at(-1)) : undefined;
        const relation = kind ?? (node.related ? `${node.hops > 1 ? "via " : ""}${role}` : link && relatedPartyLink(link) ? `related-party ${role}` : role);
        const confidence = `${Math.round((node.path?.confidence ?? 0) * 100)}% confidence`;
        const roleText = preview ? String(relation) : `${node.hops}H · ${relation}`;
        const showConfidence = displayWidth(roleText) + displayWidth(confidence) + 3 <= inner;
        const detail = !node.hops ? showTicker ? "Focus company" : companyName
          : showConfidence ? `${roleText} · ${confidence}` : roleText;
        return <Box key={node.entity.id} position="absolute" left={card.x} top={card.y} width={cellWidth - 3} height={2} zIndex={10} flexDirection="column" overflow="hidden"
          backgroundColor={desktop ? undefined : active ? selectionFill.bg : node.hops ? blendHex(colors.bg, accent, 0.12) : colors.panel}
          // The flow's card (flow.tsx): in the relationship's colour, the focus company plain.
          style={desktop ? { ...cardSurfaceStyle({ selected: active, accent: role ? accent : undefined, padding: "0 0 0 var(--gloom-space-sm)" }), cursor: "pointer" } : undefined}
          onMouseOver={() => onSelect(node.entity.id)} data-gloom-role="supply-graph-node">
          <Button label={`${prefix}${entityLabel(node.entity)}`} title={companyName} variant="plain" compact flush stopPropagation height={2} width={cellWidth - (desktop ? 5 : 3)} onPress={() => onActivate(node.entity)}>
            <Box flexDirection="column" width="100%">
              <Box flexDirection="row" height={1} gap={desktop ? 1 : 0} overflow="hidden">
                {!desktop ? <Text fg={accent}>▍</Text> : null}
                <ClippedText fg={active && !desktop ? chosenText(company ? colors.textBright : colors.textDim) : company ? colors.textBright : colors.textDim} attributes={company ? TextAttributes.BOLD : 0} text={name} width={nameWidth}
                  keepEnd={label ? counterpartyLabelEnd(label) : null} />
                {showTicker ? desktop ? <Badge label={ticker!} tone="accent" /> : <Text fg={active ? chosenText(colors.textDim) : colors.textDim}>{` ${ticker}`}</Text> : null}
              </Box>
              <Box height={1} paddingLeft={desktop ? 0 : 1} overflow="hidden"><ClippedText fg={active && !desktop ? chosenText(colors.textDim) : colors.textDim} text={detail} width={inner} /></Box>
            </Box>
          </Button>
        </Box>;
      })}
    </Box>
  </ScrollBox>;
}
