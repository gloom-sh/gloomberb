import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { signalRequest } from "../../shared/signals/signal-feed";
import { SignalPanel, submittedSignal, useSignalPage } from "../../shared/signals/signal-research";
import type { ASKGAnswerSource } from "./sources";

const related: Record<string, string[]> = {
  JOBS: ["jobs"], HIRE: ["jobs"], GUIDE: ["guidance"], KPIS: ["kpis"], CALLS: ["calls"],
  INS: ["insider"], BUZZ: ["social"], FA: ["guidance", "kpis"], SEG: ["kpis"], ANR: ["guidance"],
};
export function AnswerSignal({ prompt, sources, width, onDismiss }: {
  prompt: string; sources: readonly ASKGAnswerSource[]; width: number; onDismiss: () => void;
}) {
  const fromSignal = submittedSignal(prompt, useCloudDisplayScope());
  const cited = sources.flatMap(({ target, cites, row }) => target.kind === "pane" && row?.status === "ok" && cites.length > 0
    && Object.hasOwn(related, target.command.code) && /^[A-Z0-9.-]+(?::[A-Z0-9.-]+)?$/.test(target.command.arg) ? [target.command] : []);
  const source = new Set(cited.map((c) => c.arg)).size === 1 ? cited[0] : undefined;
  const { cards } = useSignalPage(fromSignal?.body ?? (source ? signalRequest(source.arg) : null), fromSignal ? "ask" : "ticker", fromSignal?.id);
  const match = cards.find((card) => fromSignal || (source && !card.about && related[source.code]?.includes(card.research?.action?.kind ?? "")));
  return match ? <SignalPanel key={match.id} card={match} surface="answer" width={width} onDismiss={onDismiss} /> : null;
}
