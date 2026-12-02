/**
 * Gloom Cloud's broker connections, under `/brokers`. Brokers whose connection
 * Cloud holds ("signed-in brokers") are described by the backend, so a new one
 * appears here without an app release.
 */
import { apiClient } from "../../api-client";
import type { BrokerOrderClass, BrokerOrderType, BrokerTrailingUnit } from "../../types/trading";
import { getBrokerLoopbackHost, type BrokerLoopbackHost, type BrokerSignInAnswer } from "./loopback";

interface SignedInBrokerCapabilities {
  history: boolean;
  executions: boolean;
  /**
   * Review: the broker keeps each order for the user to submit there. Direct: Gloom checks the
   * order with the broker, the user confirms that check in the ticket, and Gloom places it.
   */
  orders: false | {
    mode: "review" | "direct"; types: BrokerOrderType[]; tif?: string[];
    /**
     * Brackets and OCO pairs the broker places and runs itself on every account; absent from a server that sends
     * none. An aggregator (SnapTrade) names each account's own on the account (`BrokerAccount.orderClasses`).
     */
    orderClasses?: BrokerOrderClass[];
    /** How a trailing stop (`TRAIL` in `types`) is set. */
    trailing?: BrokerTrailingUnit[];
    /** How the orders of a bracket or OCO pair change and cancel (see `BrokerTradingCapabilities.linkedOrders`). */
    linkedOrders?: "each" | "group";
  };
  /** Connecting Gloom replaces this broker's link to other AI apps. */
  singleConnection: boolean;
  /** Shown before connecting, e.g. an account the user must create first. */
  signupNote?: string;
}

export interface SignedInBroker {
  id: string;
  name: string;
  /** Under the name where brokers are listed, for one that is not itself a broker (SnapTrade). */
  description?: string;
  capabilities: SignedInBrokerCapabilities;
  /**
   * The broker sends the browser back to this device only, never to Gloom
   * Cloud (Robinhood): the app listens for it on a local port and hands the
   * answer to Cloud, which finishes the sign-in.
   */
  loopback?: boolean;
}

export interface SignedInBrokerConnection {
  broker: string;
  status: "connected" | "reauth_required" | "not_connected";
  scopes: string[];
  canTrade: boolean;
  accountIds: string[];
  connectedAt: string | null;
  refreshedAt: string | null;
  syncedAt: string | null;
  /**
   * When the broker ends this sign-in on its own clock, however often it was
   * refreshed. Set only while connected and only for a broker that does so.
   * The three fields below are absent from a Gloom server that predates them.
   */
  expiresAt?: string | null;
  /** Within Gloom's warning window before `expiresAt` (two days), or past it: time to renew. */
  expiresSoon?: boolean;
  /** Why the broker ended the sign-in, in its own words. Null while connected. */
  lastError?: string | null;
  /**
   * Whether the broker keeps one connection per account and will ask to
   * replace the Gloom connection it lists for this one on the next sign-in:
   * while it is live, or after the broker ended it on its clock. `may` when
   * Gloom cannot tell an end from the user removing Gloom at the broker;
   * null when it will not ask (none, or another app took the account).
   * Absent from a Gloom server that predates it.
   */
  replacePrompt?: BrokerReplacePrompt | null;
}

/** What a single-connection broker asks about the Gloom connection it lists, on a new sign-in. */
export type BrokerReplacePrompt = "will" | "may";

/**
 * Public: the list does not depend on the user, so Add Broker can show it
 * signed out. `loopback` says this app listens for a sign-in that comes back
 * to the device; Cloud lists such a broker only then. It is sent only where
 * a listener can run, so the web app never lists a broker it cannot connect.
 */
export function listSignedInBrokers(
  host: BrokerLoopbackHost | null = getBrokerLoopbackHost(),
): Promise<{ connectors: SignedInBroker[] }> {
  return apiClient.brokerRequest("connectors", host ? "?loopback=1" : "");
}

export function fetchSignedInBrokerConnection(brokerId: string): Promise<SignedInBrokerConnection> {
  return apiClient.brokerRequest(brokerId, "");
}

/**
 * Opens a connect ticket. This app shows no code: it asks for a ticket that
 * only the account's own Gloom session in the browser can continue. A Cloud
 * that predates that still answers with a code, which the dialog then shows.
 * A broker that comes back to the device gets the port this app listens on,
 * and Cloud answers the sign-in's `state` for the listener to match.
 */
export function startSignedInBrokerConnect(
  brokerId: string,
  write: boolean,
  loopbackPort?: number,
): Promise<{ connectUrl: string; code?: string | null; expiresAt: string; state?: string }> {
  return apiClient.brokerRequest(brokerId, "/connect", {
    method: "POST",
    body: { write, code: false, ...(loopbackPort === undefined ? {} : { loopbackPort }) },
  });
}

/**
 * Hands Cloud the broker's answer that came back to this device, for it to
 * finish the sign-in: only the account's own pending sign-in takes it.
 * Answers the connection as `fetchSignedInBrokerConnection` does.
 */
export function completeSignedInBrokerConnect(
  brokerId: string,
  answer: BrokerSignInAnswer,
): Promise<SignedInBrokerConnection> {
  return apiClient.brokerRequest(brokerId, "/connect/complete", { method: "POST", body: answer });
}

export function disconnectSignedInBroker(brokerId: string): Promise<{ disconnected: boolean }> {
  return apiClient.brokerRequest(brokerId, "", { method: "DELETE" });
}
