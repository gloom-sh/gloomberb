import { RADIUS, SPACE } from "../../theme/ui-tokens";
import { useEffect, type ReactNode } from "react";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../ui";
import { useViewport } from "../../react/input";
import { blendHex } from "../../theme/colors";
import { useThemeColors } from "../../theme/theme-context";
import { t } from "../../i18n";
import { Button, ListView, type ListViewItem } from "../ui";
import { wrapTextLines } from "../../utils/text-wrap";
import type { ButtonProps } from "../ui/button";
import { ListRowLines } from "../ui/list-row-lines";
import { TITLEBAR_OVERLAY_HEIGHT_PX } from "../layout/titlebar-overlay";
import { RemoteSurface, useRemoteSurfaceHeader, useRemoteSurfaceHeading } from "../../remote/surface";
import { holdSetupCard } from "./setup-cards";
import { useCloudPromptsActive, useOnboardingUpgradeEnabled } from "../../plugins/cloud-prompts";

/** Spacing for the DOM card, in px. */
export const ONBOARDING_DESKTOP = {
  padding: `${SPACE.xl}px`,
  radius: RADIUS.lg,
  afterProgress: SPACE.xl,
  afterTitle: SPACE.xs,
  afterHeader: SPACE.xl,
  beforeFooter: SPACE.xl,
  buttonHeight: "28px",
} as const;

/** Cells the terminal card spends on its border and padding: what its content does not get. */
export const TERMINAL_CARD_INSET = { columns: 6, rows: 4 } as const;

/** The terminal card's size in cells: what a step asks for, clamped to what the viewport leaves. */
export function terminalCardSize(viewport: { width: number; height: number }, width: number, height: number) {
  const overlayHeight = Math.max(1, viewport.height - 1);
  const availableWidth = Math.max(1, viewport.width - 4);
  const availableHeight = Math.max(1, overlayHeight - 1);
  return {
    overlayHeight,
    width: Math.min(Math.max(42, Math.min(width, availableWidth)), availableWidth),
    height: Math.min(Math.max(10, Math.min(height, availableHeight)), availableHeight),
  };
}

export function OnboardingModal({
  children,
  width = 66,
  height = 18,
  desktopWidth,
  overWorkspace = false,
}: {
  children: ReactNode;
  /** Terminal card width in cells. */
  width?: number;
  /** Terminal card height in rows; the DOM card sizes to its content. */
  height?: number;
  /** CSS width for the DOM card when a step needs more than the default surface. */
  desktopWidth?: string;
  /** Terminal only: the open workspace stays in view around the card. */
  overWorkspace?: boolean;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const viewport = useViewport();
  // Up while drawn, so a card that must not open over it can wait (setup-cards.ts).
  useEffect(() => holdSetupCard(), []);

  // It covers the app, so remote control reads it as the open form.
  const content = <RemoteSurface kind="setup">{children}</RemoteSurface>;

  if (desktop) {
    return (
      <Box
        position="absolute"
        left={0}
        zIndex={9_998}
        alignItems="center"
        justifyContent="center"
        style={{
          top: TITLEBAR_OVERLAY_HEIGHT_PX,
          width: "100%",
          height: `calc(100% - ${TITLEBAR_OVERLAY_HEIGHT_PX}px)`,
          padding: 24,
          backgroundColor: `color-mix(in srgb, ${colors.bg} 64%, transparent)`,
          boxSizing: "border-box",
        }}
      >
        <Box
          flexDirection="column"
          style={{
            width: desktopWidth ?? "min(560px, 100%)",
            height: "auto",
            maxHeight: "calc(100vh - 88px)",
            padding: ONBOARDING_DESKTOP.padding,
            // The floating surface every dialog uses (docs/pane-conventions.md).
            backgroundColor: "var(--gloom-surface-raised)",
            border: "1px solid var(--gloom-control-border)",
            borderRadius: ONBOARDING_DESKTOP.radius,
            boxShadow: "var(--gloom-elevation)",
            boxSizing: "border-box",
            overflowY: "auto",
          }}
          data-gloom-role="onboarding-modal"
        >
          {content}
        </Box>
      </Box>
    );
  }

  const { overlayHeight, width: cardWidth, height: cardHeight } = terminalCardSize(viewport, width, height);
  const top = Math.max(0, Math.floor((overlayHeight - cardHeight) / 2));
  const left = Math.max(0, Math.floor((viewport.width - cardWidth) / 2));

  return (
    <Box
      position="absolute"
      top={1}
      left={0}
      width={viewport.width}
      height={overlayHeight}
      zIndex={9_998}
      backgroundColor={overWorkspace ? undefined : colors.bg}
    >
      <Box
        position="absolute"
        top={top}
        left={left}
        width={cardWidth}
        height={cardHeight}
        flexDirection="column"
        paddingX={2}
        paddingY={1}
        backgroundColor={colors.panel}
        borderStyle="single"
        borderColor={colors.borderFocused}
        data-gloom-role="onboarding-modal"
      >
        {content}
      </Box>
    </Box>
  );
}

/** Rows the in-flow onboarding coach strip occupies above Shell so it never covers pane content. */
export function onboardingCoachRows(viewportHeight: number): number {
  return viewportHeight < 16 ? 1 : 2;
}

export function OnboardingCoach({
  step,
  title,
  children,
  actions,
}: {
  step: string;
  title: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const viewport = useViewport();
  const rows = onboardingCoachRows(viewport.height);

  if (desktop) {
    return (
      <Box
        width="100%"
        height={rows}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        style={{
          paddingInline: "var(--gloom-inset)",
          backgroundColor: "var(--gloom-surface-raised)",
          borderBottom: "1px solid var(--gloom-control-border)",
          gap: "var(--gloom-space-sm)",
          boxSizing: "border-box",
          overflow: "hidden",
        }}
        data-gloom-role="onboarding-coach"
      >
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          <Box flexDirection="row" alignItems="center" style={{ gap: "var(--gloom-space-xs)" }} overflow="hidden">
            <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD} wrapMode="none">
              {step}
            </Text>
            <Text fg={colors.textMuted} wrapMode="none">{"·"}</Text>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
              {title}
            </Text>
          </Box>
          {rows >= 2 ? (
            <Box flexDirection="row" minWidth={0} overflow="hidden">
              {children}
            </Box>
          ) : null}
        </Box>
        <Box flexDirection="row" alignItems="center" flexShrink={0} style={{ gap: "var(--gloom-space-xs)" }}>
          {actions}
        </Box>
      </Box>
    );
  }

  // Terminal: an in-flow top band (same convention as SinceLastVisitStrip / ProWelcomeRow)
  // that shrinks Shell via topBandRows and never overlaps any pane at any terminal size.
  if (rows === 1) {
    return (
      <Box
        width="100%"
        height={1}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        paddingX={1}
        gap={1}
        backgroundColor={colors.panel}
        overflow="hidden"
        data-gloom-role="onboarding-coach"
      >
        <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD} wrapMode="none">{step}</Text>
          <Text fg={colors.textMuted} wrapMode="none">{" · "}</Text>
          <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none" truncate>{title}</Text>
        </Box>
        <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
          {actions}
        </Box>
      </Box>
    );
  }

  const wide = viewport.width >= 100;
  return (
    <Box
      width="100%"
      height={2}
      flexShrink={0}
      flexDirection="column"
      paddingX={1}
      backgroundColor={colors.panel}
      overflow="hidden"
      data-gloom-role="onboarding-coach"
    >
      {wide ? (
        <>
          <Box height={1} flexDirection="row" alignItems="center" justifyContent="space-between" gap={1} overflow="hidden">
            <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
              <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD} wrapMode="none">{step}</Text>
              <Text fg={colors.textMuted} wrapMode="none">{" · "}</Text>
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none" truncate>{title}</Text>
            </Box>
            <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
              {actions}
            </Box>
          </Box>
          <Box height={1} flexDirection="row" alignItems="center" overflow="hidden">
            {children}
          </Box>
        </>
      ) : (
        <>
          <Box height={1} flexDirection="row" alignItems="center" overflow="hidden">
            <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD} wrapMode="none">{step}</Text>
            <Text fg={colors.textMuted} wrapMode="none">{" · "}</Text>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none" truncate>{title}</Text>
          </Box>
          <Box height={1} flexDirection="row" alignItems="center" gap={1} overflow="hidden">
            {actions}
          </Box>
        </>
      )}
    </Box>
  );
}

export function OnboardingTitle({
  step,
  title,
  titleSuffix,
  description,
  standalone = false,
  compact = false,
  columns,
}: {
  step?: string;
  title: string;
  /** Terminal only: the card's content columns, which the description wraps at as `onboardingDescriptionExtraRows` counts it. */
  columns?: number;
  /** No progress header above it, so it sits at the top of the card. */
  standalone?: boolean;
  /** Terminal only: no blank rows around the description, for a card with no rows to spare. */
  compact?: boolean;
  /** Short qualifier after the title, e.g. how many months yearly saves. */
  titleSuffix?: string;
  description?: string;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  useRemoteSurfaceHeading({ step, title: titleSuffix ? `${title} ${titleSuffix}` : title, description });

  if (desktop) {
    return (
      <Box flexDirection="column" style={{ marginTop: standalone ? 0 : ONBOARDING_DESKTOP.afterProgress }}>
        {step ? (
          <Text
            fg={colors.borderFocused}
            attributes={TextAttributes.BOLD}
            style={{ fontSize: "var(--gloom-type-ui)" }}
          >
            {step}
          </Text>
        ) : null}
        <Box
          flexDirection="row"
          alignItems="baseline"
          minWidth={0}
          style={{ marginTop: step ? "var(--gloom-space-xs)" : 0, gap: "var(--gloom-space-sm)" }}
        >
          <Text
            fg={colors.textBright}
            attributes={TextAttributes.BOLD}
            wrapText
            // The heading step of the type scale (src/theme/ui-tokens.ts).
            style={{ fontSize: "var(--gloom-type-heading)", lineHeight: 1.25 }}
          >
            {title}
          </Text>
          {titleSuffix ? <Text fg={colors.textMuted}>{titleSuffix}</Text> : null}
        </Box>
        {description ? (
          <Text
            fg={colors.textDim}
            wrapText
            style={{ marginTop: ONBOARDING_DESKTOP.afterTitle }}
          >
            {description}
          </Text>
        ) : null}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {step ? (
        <Box height={1}>
          <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD}>{step}</Text>
        </Box>
      ) : null}
      <Box height={1} flexDirection="row" gap={titleSuffix ? 1 : 0}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{title}</Text>
        {titleSuffix ? <Text fg={colors.textMuted}>{titleSuffix}</Text> : null}
      </Box>
      {description ? (
        <>
          {compact ? null : <Box height={1} />}
          <Box minHeight={compact ? undefined : 2} flexShrink={0} flexDirection="column">
            {columns
              ? onboardingDescriptionLines(description, columns).map((line, index) => (
                <Box key={index} height={1}><Text fg={colors.textDim}>{line}</Text></Box>
              ))
              : <Text fg={colors.textDim} wrapText>{description}</Text>}
          </Box>
        </>
      ) : null}
    </Box>
  );
}

/**
 * Rows a terminal card's description takes past the ones its title reserves (two, one when compact), wrapped at
 * the card's content `columns`: a narrow window wraps it onto more, and the card grows by them instead of
 * drawing what follows over it.
 */
export function onboardingDescriptionExtraRows(description: string | undefined, columns: number, compact = false): number {
  if (!description) return 0;
  return Math.max(0, onboardingDescriptionLines(description, Math.max(8, columns)).length - (compact ? 1 : 2));
}

/** A description's lines at `columns`: each of its own lines wrapped, with no blank row between them. */
function onboardingDescriptionLines(description: string, columns: number): string[] {
  return description.split("\n").flatMap((line) => wrapTextLines(line, columns));
}

export type OnboardingSectionId = "portfolio" | "cloud" | "pro";

export function OnboardingHeader({
  active,
  available,
  onNavigate,
  onDismiss,
  dismissShortcut,
  dismissing = false,
  dismissDisabled = false,
  showDismiss = true,
}: {
  active?: OnboardingSectionId;
  available?: Partial<Record<OnboardingSectionId, boolean>>;
  onNavigate?: (section: OnboardingSectionId) => void;
  onDismiss: () => void;
  /** The key the wizard binds to Skip setup, shown on the button. */
  dismissShortcut?: string;
  dismissing?: boolean;
  dismissDisabled?: boolean;
  showDismiss?: boolean;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const cloudPrompts = useCloudPromptsActive();
  const onboardingUpgrade = useOnboardingUpgradeEnabled();
  const sections: Array<{ id: OnboardingSectionId; label: string }> = [
    { id: "portfolio", label: t("Portfolio") },
    ...(cloudPrompts ? [{ id: "cloud" as const, label: t("Gloom Cloud") }] : []),
    ...(onboardingUpgrade ? [{ id: "pro" as const, label: t("Plans") }] : []),
  ];
  useRemoteSurfaceHeader({
    section: sections.find((section) => section.id === active)?.label,
    cancel: showDismiss && !dismissing && !dismissDisabled ? onDismiss : undefined,
  });

  if (!desktop) {
    return (
      <Box height={1} flexDirection="row" justifyContent="space-between">
        <Text fg={colors.textMuted}>{t("GLOOM SETUP")}</Text>
        {showDismiss ? (
          <Button
            label={dismissing ? "Closing..." : "Skip setup"}
            variant="ghost"
            disabled={dismissing || dismissDisabled}
            shortcut={dismissShortcut}
            onPress={onDismiss}
          />
        ) : null}
      </Box>
    );
  }

  // Progress, not navigation: three segments, the current one lit, the ones
  // behind it filled. A filled segment is a way back unless the wizard marks
  // it unavailable: a step done for good stays filled and is not offered again.
  const activeIndex = sections.findIndex((section) => section.id === active);
  return (
    <Box flexDirection="row" alignItems="flex-start" justifyContent="space-between" minWidth={0}>
      <Box flexDirection="row" style={{ gap: 10, width: 288, flexShrink: 0 }} data-gloom-role="onboarding-progress">
        {sections.map((section, index) => {
          const state = index === activeIndex ? "current" : index < activeIndex ? "done" : "upcoming";
          const clickable = state !== "current" && available?.[section.id] !== false && !!onNavigate;
          const bar = state === "current"
            ? colors.borderFocused
            : state === "done"
              ? colors.textDim
              : blendHex(colors.border, colors.bg, 0.3);
          const label = state === "current"
            ? colors.textBright
            : state === "done"
              ? colors.text
              : colors.textMuted;
          return (
            <Box
              key={section.id}
              flexDirection="column"
              flexGrow={1}
              minWidth={0}
              data-gloom-interactive={clickable ? "true" : undefined}
              // The wizard jumps to a section on its digit too.
              title={clickable ? `${section.label} (${index + 1})` : undefined}
              onMouseDown={clickable ? () => onNavigate?.(section.id) : undefined}
              style={{ gap: "var(--gloom-space-xs)", cursor: clickable ? "pointer" : "default" }}
            >
              <Box style={{ height: 2, borderRadius: 1, backgroundColor: bar }} />
              <Text fg={label} style={{ lineHeight: "14px", fontWeight: state === "current" ? 700 : 400 }}>
                {section.label}
              </Text>
            </Box>
          );
        })}
      </Box>
      {showDismiss ? (
        <Box flexDirection="row" style={{ marginLeft: 12, marginTop: -6, flexShrink: 0 }}>
          <Button
            label={dismissing ? "Closing..." : "Skip setup"}
            variant="plain"
            height={1}
            disabled={dismissing || dismissDisabled}
            shortcut={dismissShortcut}
            onPress={onDismiss}
          />
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Footer row. On the DOM renderer the hint sits on the left and the buttons
 * on the right of the same line, so nothing floats. Terminal steps print
 * their hints in the body and ignore `hint`.
 */
export function OnboardingActions({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const colors = useThemeColors();
  if (desktop) {
    return (
      <Box
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        minWidth={0}
        style={{ marginTop: ONBOARDING_DESKTOP.beforeFooter, gap: 16 }}
      >
        <Box flexDirection="row" alignItems="center" flexGrow={1} minWidth={0} overflow="hidden">
          {typeof hint === "string" ? <Text fg={colors.textMuted}>{hint}</Text> : hint}
        </Box>
        <Box flexDirection="row" alignItems="center" style={{ gap: 8, flexShrink: 0 }}>
          {children}
        </Box>
      </Box>
    );
  }
  // A button that does not fit beside the one before it wraps under it: the
  // card is narrower than the row in a long language or a narrow terminal.
  return (
    <Box
      flexDirection="row"
      flexWrap="wrap"
      justifyContent="flex-start"
      alignItems="center"
      columnGap={1}
    >
      {children}
    </Box>
  );
}

export function OnboardingButton(props: ButtonProps) {
  const desktop = useUiCapabilities().nativePaneChrome === true;
  return <Button {...props} height={props.height ?? (desktop ? ONBOARDING_DESKTOP.buttonHeight : 1)} />;
}

export function OnboardingChoiceList({
  items,
  selectedIndex,
  onSelect,
  onActivate,
}: {
  items: ListViewItem[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  onActivate: (index: number) => void;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;

  if (!desktop) {
    return (
      <Box flexDirection="column">
        {items.map((item, index) => {
          const selected = index === selectedIndex;
          const rowBg = selected ? colors.selected : colors.bg;
          return (
            <Box
              key={item.id}
              flexDirection="column"
              flexShrink={0}
              backgroundColor={rowBg}
              onMouseDown={() => {
                if (item.disabled) return;
                onSelect(index);
                onActivate(index);
              }}
            >
              <Box height={1} flexDirection="row" justifyContent="space-between">
                <Box flexDirection="row" flexGrow={1} minWidth={0} overflow="hidden">
                  <Text fg={selected ? colors.selectedText : colors.textDim}>{selected ? "▸ " : "  "}</Text>
                  <Text
                    fg={selected ? colors.textBright : colors.textDim}
                    attributes={selected ? TextAttributes.BOLD : 0}
                  >
                    {item.label}
                  </Text>
                </Box>
                {item.detail ? <Text fg={colors.textMuted}>{item.detail}</Text> : null}
              </Box>
              {item.description ? (
                // Takes the lines it needs: a cut one would lose what the choice costs.
                <Box paddingLeft={2} minWidth={0}>
                  <Text fg={selected ? colors.text : colors.textMuted}>{item.description}</Text>
                </Box>
              ) : null}
            </Box>
          );
        })}
      </Box>
    );
  }

  return (
    <ListView
      items={items}
      selectedIndex={selectedIndex}
      onSelect={onSelect}
      onActivate={(_item, index) => onActivate(index)}
      surface="framed"
      rowGap={0}
      // Two lines where a choice says more under its name; one where none does.
      rowHeight={items.some((item) => item.description) ? 2 : 1}
      selectOnHover
      renderRow={(item, state) => (
        <Box flexDirection="row" alignItems="center" width="100%" minWidth={0}>
          <Box flexDirection="row" flexGrow={1} minWidth={0}>
            <ListRowLines
              label={item.label}
              description={item.description}
              leading={item.leading}
              labelColor={state.selected ? colors.textBright : colors.text}
              labelBold={state.selected}
            />
          </Box>
          {item.detail ? (
            <Text fg={colors.borderFocused} attributes={TextAttributes.BOLD} style={{ marginLeft: 10 }}>
              {item.detail}
            </Text>
          ) : null}
        </Box>
      )}
    />
  );
}

export function OnboardingFeature({
  title,
  description,
  rows = 2,
}: {
  title: string;
  description: string;
  /** Terminal rows for the title and the description under it; 1 keeps the title alone. The DOM card sizes to its text. */
  rows?: number;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  if (!desktop) {
    const descriptionRows = Math.max(0, rows - 1);
    return (
      <Box height={1 + descriptionRows} flexDirection="row" minWidth={0}>
        <Box width={2} height={1}><Text fg={colors.positive}>· </Text></Box>
        <Box flexDirection="column" flexGrow={1} minWidth={0}>
          <Box height={1} overflow="hidden"><Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{title}</Text></Box>
          {descriptionRows > 0 ? (
            <Box height={descriptionRows} overflow="hidden"><Text fg={colors.textMuted}>{description}</Text></Box>
          ) : null}
        </Box>
      </Box>
    );
  }
  return (
    <Box
      flexDirection="row"
      minWidth={0}
      style={desktop ? { alignItems: "flex-start" } : undefined}
    >
      <Box
        width="6px"
        height="6px"
        backgroundColor={colors.positive}
        style={{ borderRadius: RADIUS.full, flexShrink: 0, marginTop: 6, marginRight: 10 }}
      />
      <Box flexDirection="column" flexGrow={1} minWidth={0}>
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText>
          {title}
        </Text>
        <Text fg={colors.textMuted} wrapText>
          {description}
        </Text>
      </Box>
    </Box>
  );
}
