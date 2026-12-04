import { useEffect, useReducer } from "react";
import type { ChatMessage } from "../../../../../api-client";
import { toTimestampMillis } from "../../../../../utils/timestamp";

/** A message you just sent looks sent. */
const SLOW_SEND_THRESHOLD_MS = 8_000;

function isSlowPendingSend(msg: ChatMessage, now: number): boolean {
  if (msg.clientStatus !== "sending") return false;
  const startedAt = toTimestampMillis(msg.createdAt);
  return Number.isNaN(startedAt) || now - startedAt >= SLOW_SEND_THRESHOLD_MS;
}

/** True once a pending send has been waiting past the threshold. */
export function useSlowPendingSend(msg: ChatMessage): boolean {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const pending = msg.clientStatus === "sending";
  const slow = isSlowPendingSend(msg, Date.now());

  useEffect(() => {
    if (!pending || slow) return;
    const remaining = toTimestampMillis(msg.createdAt) + SLOW_SEND_THRESHOLD_MS - Date.now();
    const timer = setTimeout(rerender, Math.max(remaining, 0));
    return () => clearTimeout(timer);
  }, [pending, slow, msg.createdAt]);

  return slow;
}
