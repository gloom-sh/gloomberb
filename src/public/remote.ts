/** The running app's remote-control endpoint (`gloomberb/remote`). */

export {
  RemoteAppAmbiguousError,
  RemoteAppError,
  RemoteAppNotRunningError,
  RemoteAppUnreachableError,
  sendRemoteControlRequest,
} from "../remote/client";
export type { SendRemoteControlRequestOptions } from "../remote/client";
export type {
  RemoteAppKind,
  RemoteControlRequest,
  RemoteControlResponse,
  RemoteMarketDataRequest,
} from "../remote/types";
