import type { BrokerConnectionStatus } from "../types/broker";
import type { QuoteSubscriptionTarget } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { BrokerOrder } from "../types/trading";

export const BROKER_CAPABILITY_ID = "broker.core";
export const NOTES_FILES_CAPABILITY_ID = "notes.files";
export const AI_RUNNER_CAPABILITY_ID = "ai.runner";
/** The desktop Bun process's listener for a broker sign-in that comes back to the device. */
export const BROKER_SIGN_IN_CAPABILITY_ID = "broker.sign-in";

export type BrokerStatusEvent = {
  kind: "status";
  instanceId: string;
  status: BrokerConnectionStatus;
};

export type BrokerQuoteEvent = {
  kind: "quote";
  target: QuoteSubscriptionTarget;
  quote: Quote;
};

/** An order change, or the order stream going live or quiet, from `BrokerAdapter.subscribeOrders`. */
export type BrokerOrderEvent =
  | { kind: "order"; order: BrokerOrder }
  | { kind: "orders-live"; live: boolean };

export type BrokerRemoteEvent = BrokerStatusEvent | BrokerQuoteEvent | BrokerOrderEvent;

/** What an AI runtime reports while it signs an account in. */
export type AiAuthProgressEvent =
  | {
      type: "info";
      message: string;
      links?: readonly { url: string; label?: string }[];
    }
  | {
      type: "auth_url";
      url: string;
      instructions?: string;
    }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | {
      type: "progress";
      message: string;
    };

/** One turn of an agent transcript, carried back so a thread survives a restart. */
export interface AiRunnerAgentMessage {
  role: string;
  [key: string]: unknown;
}

export type AiRunnerEvent =
  | { kind: "chunk"; output: string }
  | { kind: "done"; output: string; agentMessages?: AiRunnerAgentMessage[] }
  | { kind: "cancelled" }
  | { kind: "error"; error: string }
  | { kind: "account-auth"; event: AiAuthProgressEvent }
  | { kind: "account-connected"; catalog: unknown }
  | { kind: "account-error"; error: string };
