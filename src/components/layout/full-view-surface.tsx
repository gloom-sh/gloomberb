import { memo } from "react";
import type { FullView } from "../../full-views/registry";
import type { PluginRegistry } from "../../plugins/registry";
import { useThemeColors } from "../../theme/theme-context";
import { Box, useUiCapabilities } from "../../ui";
import { PaneContent } from "./pane/content";
import { PaneFooterKeys, PaneFooterProvider } from "./pane/footer";

/**
 * A full view on the window: its pane drawn across the layout's place with
 * none of a pane's chrome (no header, border or footer row), and the keys
 * its footer would show still bound while it has the window.
 *
 * Off screen it stays mounted and hidden, without focus, so what it was
 * doing goes on and it is as it was left when its tab is chosen again.
 */
export const FullViewSurface = memo(function FullViewSurface({
  view,
  active,
  pluginRegistry,
  width,
  height,
}: {
  view: FullView;
  active: boolean;
  pluginRegistry: PluginRegistry;
  /** The layout's place, in cells. */
  width: number;
  height: number;
}) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const def = pluginRegistry.panes.get(view.paneType);
  if (!def) return null;
  return (
    <Box
      position="absolute"
      left={0}
      top={0}
      // The desktop and the web lay the place out in CSS, which a count of cells only approximates.
      width={nativePaneChrome ? "100%" : width}
      height={nativePaneChrome ? "100%" : height}
      visible={active}
      flexDirection="column"
      backgroundColor={colors.bg}
      overflow="hidden"
      data-gloom-role="full-view"
      data-gloom-full-view={view.id}
    >
      <PaneFooterProvider>
        {(footer) => (
          <>
            <PaneFooterKeys paneId={view.paneId} footer={footer} focused={active} />
            <PaneContent
              component={def.component}
              paneId={view.paneId}
              paneType={view.paneType}
              title={view.label}
              focused={active}
              width={width}
              height={height}
              inView={active}
            />
          </>
        )}
      </PaneFooterProvider>
    </Box>
  );
});
