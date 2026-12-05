import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../../../components";
import { EmbeddedPane } from "../../../../components/layout/embedded-pane";
import type { PaneRuntimeState } from "../../../../core/state/app/state";
import { EMBEDDED_PANE_ID_PREFIX } from "../../../../layout/embedded-pane-id";
import { buildPaneSharePayload } from "../../../../shares/pane";
import { openSharedPane } from "../../../../shares/open";
import { materializeMarketplaceLayout } from "../../../../shares/portable-layout";
import type { AppConfig, PaneInstanceConfig } from "../../../../types/config";
import { Box } from "../../../../ui";
import { logFailure } from "../../../../utils/log-failure";
import { getSharedRegistry } from "../../../registry";
import { ANSWER_BLOCK_FRAME_STYLE } from "./answer-block";
import type { ASKGAnswerPane } from "./answer-panes";
import { buildASKGSourceShare } from "./host";
import { formatSourceCommand } from "./sources";

/**
 * A pane an answer holds (answer-panes.ts), drawn as the pane a layout would
 * show for the same words: live, with its own tabs and ranges under the
 * pointer. "Add to layout" sets it in the layout as it stands here, with
 * whatever the reader changed in it, and there it goes on updating like any
 * other pane.
 *
 * Desktop and web only. The words are resolved once, as a source's are
 * (`buildASKGSourceShare`); one that cannot be resolved draws nothing, and
 * the answer reads on without it.
 */

interface Held {
  instance: PaneInstanceConfig;
  paneState: PaneRuntimeState;
}

export function AnswerPane({
  pane,
  blockId,
  width,
  getConfig,
  onNotice,
}: {
  pane: ASKGAnswerPane;
  /** Unique among the panes on screen: the turn and the pane's place in it. */
  blockId: string;
  /** The cells the block has to draw in (`useBlockColumn`). */
  width: number;
  /** The app's config when the pane is resolved. */
  getConfig: () => AppConfig;
  /** Says what went wrong with "Add to layout". */
  onNotice: (message: string) => void;
}) {
  const registry = getSharedRegistry() ?? null;
  const words = formatSourceCommand(pane.command);
  const [held, setHeld] = useState<Held | null>(null);
  const [failed, setFailed] = useState(false);
  // What the pane is now, with what the reader set in it: that is what goes to the layout.
  const nowRef = useRef<Held | null>(null);
  const getConfigRef = useRef(getConfig);
  getConfigRef.current = getConfig;

  useEffect(() => {
    let live = true;
    setHeld(null);
    setFailed(false);
    nowRef.current = null;
    buildASKGSourceShare(pane.command, getConfigRef.current()).then((share) => {
      if (!live) return;
      const made = share.data.version === 2
        ? materializeMarketplaceLayout(share.data.layout, (paneId) => `${EMBEDDED_PANE_ID_PREFIX}${paneId}:${blockId}`)
        : null;
      const instance = made?.layout.instances[0];
      if (!made || !instance) {
        setFailed(true);
        return;
      }
      const next = { instance, paneState: made.paneState[instance.instanceId] ?? {} };
      nowRef.current = next;
      setHeld(next);
    }).catch((error: unknown) => {
      logFailure("cloud.askg.answer-pane", `Drawing ${words} failed`)(error);
      if (live) setFailed(true);
    });
    return () => {
      live = false;
    };
    // The command is its words.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId, words]);

  const keep = useCallback((instance: PaneInstanceConfig, paneState: PaneRuntimeState) => {
    nowRef.current = { instance, paneState };
  }, []);

  const addToLayout = useCallback(() => {
    const now = nowRef.current;
    if (!registry || !now) return;
    const share = buildPaneSharePayload(registry, now.instance, now.paneState);
    if (!share) {
      onNotice(`Could not add ${words} to the layout.`);
      return;
    }
    openSharedPane(share.data, () => onNotice("Panes cannot open from here."), { placement: "docked" });
  }, [onNotice, registry, words]);

  if (!registry || failed) return null;
  return (
    <Box flexDirection="column" paddingTop={1} flexShrink={0} data-gloom-role="askg-answer-pane" data-gloom-pane-words={words}>
      <Box flexDirection="column" flexShrink={0} style={ANSWER_BLOCK_FRAME_STYLE}>
        {held ? (
          <EmbeddedPane
            key={held.instance.instanceId}
            instance={held.instance}
            paneState={held.paneState}
            pluginRegistry={registry}
            width={Math.max(24, width)}
            height={pane.rows}
            onChange={keep}
            actions={<Button label="Add to layout" variant="ghost" compact stopPropagation onPress={addToLayout} />}
          />
        ) : <Box height={pane.rows} flexShrink={0} />}
      </Box>
    </Box>
  );
}
