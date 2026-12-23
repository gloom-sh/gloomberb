import { t } from "../../../../i18n";
import {
  useEffect,
  useRef,
  useState,
} from "react";
import { type VerifiedCloudSession } from "../../../../api-client/verified-session";
import {
  Box,
  useUiCapabilities,
} from "../../../../ui";
import {
  Button,
  EmptyState,
} from "../../../../components";
import { truncateWithEllipsis } from "../../../../utils/text-wrap";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { loadAskSignalFeed, type AskFeedCard } from "../../shared/signals/signal-feed";
import { logFailure } from "../../../../utils/log-failure";

export const NO_FEED: readonly AskFeedCard[] = [];

/** How long an answer of the signal feed stands before the first look asks again: the stories behind it change a few times a day. */
export const SIGNAL_FEED_EVERY_MS = 30 * 60_000;

/** How soon the first look reads the prices again after it comes up (the app is still fetching them at launch), and how often after. */
export const FIRST_LOOK_EARLY_MS = [2_000, 6_000, 15_000];

export const FIRST_LOOK_EVERY_MS = 60_000;

/** How often the tab's first look reads the prices of the person's names again. */
export const FIRST_LOOK_PRICES_EVERY_MS = 5 * 60_000;

/** A count that goes up when the first look should read what is on hand again; still while `active` is false. */
export function useFirstLookClock(active: boolean): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const bump = () => setTick((value) => value + 1);
    const early = FIRST_LOOK_EARLY_MS.map((delay) => setTimeout(bump, delay));
    const every = setInterval(bump, FIRST_LOOK_EVERY_MS);
    return () => {
      for (const timer of early) clearTimeout(timer);
      clearInterval(every);
    };
  }, [active]);
  return tick;
}

/** The first look: what to ask, and three questions that ask themselves. */
export function ASKGWelcome({
  examples,
  width,
  selectedIndex,
  onAsk,
}: {
  examples: string[];
  width: number;
  selectedIndex: number | null;
  onAsk: (question: string) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  return (
    <Box flexDirection="column" paddingTop={1}>
      <EmptyState
        title={t("Ask about your portfolio, a ticker or the market.")}
        hint={t("Gloom reads your panes and data to answer, and lists each source it used.")}
      />
      {/* The empty state's actions: each sends its question. A terminal
          button has no border, so a blank row keeps the three apart. */}
      <Box flexDirection="column" alignItems="flex-start" paddingTop={1} gap={nativePaneChrome ? 0.5 : 1}>
        {examples.map((question, index) => (
          <Button
            key={question}
            label={nativePaneChrome ? question : truncateWithEllipsis(question, Math.max(10, width - 4))}
            variant="ghost"
            active={selectedIndex === index}
            onPress={() => onAsk(question)}
          />
        ))}
      </Box>
    </Box>
  );
}

/**
 * The cards of one request to the signal feed (signal-feed.ts): asked with the tickers alone, while the first look has
 * the keyboard. An answer stands for half an hour, so coming back to the tab does not ask again.
 */
export function useAskSignalFeed(body: string | null, reads: boolean, cloudSession: VerifiedCloudSession | null): readonly AskFeedCard[] {
  const scope = useCloudDisplayScope();
  const [answer, setAnswer] = useState<{ scope: string; body: string; at: number; cards: readonly AskFeedCard[] } | null>(null);
  const answerRef = useRef(answer);
  answerRef.current = answer;
  useEffect(() => {
    if (!scope || !body || !cloudSession) {
      setAnswer(null);
      return;
    }
    if (!reads) return;
    const abort = new AbortController();
    const read = () => {
      if (cloudSession.signal.aborted) return;
      const held = answerRef.current;
      if (held && held.scope === scope && held.body === body && Date.now() - held.at < SIGNAL_FEED_EVERY_MS) return;
      loadAskSignalFeed(body, abort.signal).then((cards) => {
        if (!abort.signal.aborted) setAnswer({ scope, body, at: Date.now(), cards });
      }, (error: unknown) => {
        if (abort.signal.aborted) return;
        setAnswer({ scope, body, at: Date.now(), cards: NO_FEED });
        logFailure("cloud.askg.first-look", "Reading the signals in the first look's names failed")(error);
      });
    };
    read();
    const timer = setInterval(read, FIRST_LOOK_PRICES_EVERY_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [body, cloudSession, reads, scope]);
  return answer && answer.scope === scope && answer.body === body ? answer.cards : NO_FEED;
}
