import { isProviderBusy, ProviderBusyError } from "../sources/provider-errors";
import type { DataProvider, SearchRequestContext } from "../types/data-provider";
import type { InstrumentSearchResult } from "../types/instrument";

interface SearchReplyRequest {
  query: string;
  context?: SearchRequestContext;
  /** `first` settles for a fast source's rows, `whole` waits for every source. */
  reply: "first" | "whole";
}

/** A search's answer for a caller the desktop bridge cannot call back: what `SearchRequestContext` would tell it. */
interface SearchReply {
  results: InstrumentSearchResult[];
  /** The catalogue is still being asked. Asking for the `whole` answer joins the same search. */
  partial?: boolean;
  /** Why the rows may not be all of them. Only the word that search was busy crosses the bridge as such. */
  failure?: { message: string; busy: boolean };
}

export function replyToSearch(provider: Pick<DataProvider, "search">, { query, context, reply }: SearchReplyRequest): Promise<SearchReply> {
  return new Promise((resolve, reject) => {
    let failure: SearchReply["failure"];
    provider.search(query, {
      ...context,
      onPartial: reply === "first" ? (results) => resolve({ results, partial: true }) : undefined,
      onIncomplete: (error) => { failure = { message: error.message, busy: isProviderBusy(error) }; },
    }).then((results) => resolve({ results, failure }), reject);
  });
}

export async function searchByReply(
  ask: (request: SearchReplyRequest) => Promise<SearchReply>,
  query: string,
  { onPartial, onIncomplete, ...context }: SearchRequestContext,
): Promise<InstrumentSearchResult[]> {
  let answer = await ask({ query, context, reply: onPartial ? "first" : "whole" });
  if (answer.partial) {
    onPartial?.(answer.results);
    answer = await ask({ query, context, reply: "whole" });
  }
  if (answer.failure) {
    const { message, busy } = answer.failure;
    onIncomplete?.(busy ? new ProviderBusyError(message) : new Error(message));
  }
  return answer.results;
}
