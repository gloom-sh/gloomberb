import { CloudOffError, isBlockedCloudUrl } from "../api-client/cloud-switch";

export type HttpFetchTransport = (url: string, init?: RequestInit) => Promise<Response>;

export interface HttpFetchTransportOptions {
  /** Whether the transport resolves as soon as headers arrive and exposes a live `response.body`. */
  streaming?: boolean;
}

let httpFetchTransport: HttpFetchTransport | null = null;
let httpFetchStreaming = true;

export function setHttpFetchTransport(
  transport: HttpFetchTransport | null,
  options: HttpFetchTransportOptions = {},
): void {
  httpFetchTransport = transport;
  httpFetchStreaming = transport ? options.streaming ?? false : true;
}

/** False when the installed transport buffers whole responses. */
export function isHttpFetchStreaming(): boolean {
  return httpFetchStreaming;
}

export function httpFetch(url: string, init?: RequestInit): Promise<Response> {
  if (isBlockedCloudUrl(url)) return Promise.reject(new CloudOffError());
  return (httpFetchTransport ?? globalThis.fetch)(url, init);
}
