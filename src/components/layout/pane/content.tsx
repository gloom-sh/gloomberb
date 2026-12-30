import { memo, Profiler, Suspense, useCallback, useEffect, useMemo, useReducer, useSyncExternalStore, type ReactNode } from "react";
import { useAppLanguage } from "../../../i18n/react";
import { isPerfTraceEnabled, recordPerfSample } from "../../../utils/perf-marks";
import { PaneFocusedProvider, PaneInViewProvider } from "../../../state/app/activity";
import { PaneInstanceProvider, useAppSelector } from "../../../state/app/context";
import { paneSubject } from "../../../core/state/app/instrument";
import { RemoteUiPaneScope } from "../../../remote/semantic-tree";
import { useThemeColors } from "../../../theme/theme-context";
import { PaneKeyboardScrollController } from "../../../state/pane-scroll-registry";
import type { PaneDef } from "../../../types/plugin";
import { Box } from "../../../ui";
import { PaneErrorBoundary } from "./error-boundary";
import { usePaneFooterSubject } from "./footer/registration";
import { PaneTickerFateGate } from "./ticker-fate-gate";
import { apiClient } from "../../../api-client";
import { PaneSurfaceContext } from "../../ui/refused-read";
import { PaneStatusBody } from "../../ui/status";

// Under GLOOMBERB_PERF_TRACE every pane commit is reported by pane, which is
// how a store update that fans out to the whole layout gets attributed. The
// Profiler is inert in production builds and absent from the tree otherwise.
function PaneRenderTrace({ paneId, paneType, children }: { paneId: string; paneType: string; children: ReactNode }) {
  if (!isPerfTraceEnabled()) return children;
  return (
    <Profiler
      id={paneId}
      onRender={(_id, phase, actualDuration) => {
        recordPerfSample("pane.render", actualDuration, { paneId, paneType, phase });
      }}
    >
      {children}
    </Profiler>
  );
}

interface PaneContentProps {
  component: PaneDef["component"];
  paneId: string;
  paneType: string;
  /** The header's title, named by the failure card when the pane throws. */
  title: string;
  focused: boolean;
  width: number;
  height: number;
  /** False while the pane is covered on screen; its streams drop to the off-screen cadence. */
  inView?: boolean;
  /** Passed to the pane as `close` (floating panes). */
  onClose?: (paneId: string) => void;
  /** Takes the pane out of its layout; the failure card offers it. Keep it stable: the content is memoized. */
  closePane?: (paneId: string) => void;
}

const subscribeSession = (listener: () => void) => apiClient.subscribeCurrentUser(listener);
const sessionPending = () => apiClient.isDisplayScopePending();

function PaneSessionGate({ children }: { children: ReactNode }) {
  return useSyncExternalStore(subscribeSession, sessionPending, sessionPending) ? <PaneStatusBody loading /> : children;
}

const SUSPENDED_PANE_RETRY_MS = 500;

/**
 * A plugin's own `React.lazy` pane suspends here; built-in panes draw their own loading body
 * (`lazyBuiltinComponent`). Once the module arrives React draws the pane in a retry lane, which every
 * ordinary update interrupts and which never expires, so on a busy screen it may never appear. While
 * the fallback shows, an ordinary update of the boundary tries the pane again in a lane React finishes.
 */
function PaneSuspense({ children }: { children: ReactNode }) {
  const [, retry] = useReducer((count: number) => count + 1, 0);
  return <Suspense fallback={<SuspendedPaneBody retry={retry} />}>{children}</Suspense>;
}

function SuspendedPaneBody({ retry }: { retry: () => void }) {
  useEffect(() => {
    const timer = setInterval(retry, SUSPENDED_PANE_RETRY_MS);
    return () => clearInterval(timer);
  }, [retry]);
  return <PaneStatusBody loading />;
}

/** Tells the footer what the pane shows, so that its warnings are read for that. Whatever the pane names itself comes first. */
function PaneFooterSubject({ paneId, paneType }: { paneId: string; paneType: string }) {
  usePaneFooterSubject(useAppSelector((state) => paneSubject(state, paneId)) ?? paneType, Number.MAX_SAFE_INTEGER);
  return null;
}

export const PaneContent = memo(function PaneContent({
  component: Component,
  paneId,
  paneType,
  title,
  focused,
  width,
  height,
  inView = true,
  onClose,
  closePane,
}: PaneContentProps) {
  // The pane reads text and colors while it renders, so either redraws it.
  const language = useAppLanguage();
  const theme = useThemeColors();
  const close = useCallback(() => {
    onClose?.(paneId);
  }, [onClose, paneId]);
  const closeFailedPane = useCallback(() => {
    closePane?.(paneId);
  }, [closePane, paneId]);
  // Built again only when what the pane is given changes.
  const body = useMemo(() => (
    <PaneErrorBoundary paneType={paneType} title={title} onClose={closePane ? closeFailedPane : undefined}>
      <PaneRenderTrace paneId={paneId} paneType={paneType}>
        <PaneTickerFateGate paneId={paneId}>
          <PaneSuspense>
            <Component
              paneId={paneId}
              paneType={paneType}
              focused={focused}
              width={width}
              height={height}
              close={onClose ? close : undefined}
            />
          </PaneSuspense>
        </PaneTickerFateGate>
      </PaneRenderTrace>
    </PaneErrorBoundary>
  ), [Component, close, closeFailedPane, closePane, focused, height, language, onClose, paneId, paneType, theme, title, width]);

  return (
    <PaneInstanceProvider paneId={paneId}>
      <RemoteUiPaneScope paneId={paneId}>
        <PaneInViewProvider value={inView}>
          <PaneFocusedProvider value={focused}>
            <PaneKeyboardScrollController paneId={paneId} focused={focused} />
            <PaneFooterSubject paneId={paneId} paneType={paneType} />
            <Box
              flexDirection="column"
              flexGrow={1}
              flexShrink={1}
              flexBasis={0}
              minWidth={0}
              minHeight={0}
              overflow="hidden"
              data-gloom-role="pane-content"
            >
              <PaneSurfaceContext.Provider value={paneType}>
                <PaneSessionGate>{body}</PaneSessionGate>
              </PaneSurfaceContext.Provider>
            </Box>
          </PaneFocusedProvider>
        </PaneInViewProvider>
      </RemoteUiPaneScope>
    </PaneInstanceProvider>
  );
});
