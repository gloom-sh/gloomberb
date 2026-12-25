/**
 * Why an update step failed, as a fixed phase and code rather than the error text: the header says the
 * reason in a few words, and error tracking gets the same two values, which carry no path, URL or account name.
 */

/** The step that failed. `relaunch` is getting back into the app after an install. */
export type UpdateFailurePhase = "check" | "download" | "verify" | "apply" | "relaunch";

const UPDATE_FAILURE_CODES = [
  /** No route to the release server: offline, DNS, refused, TLS. */
  "offline",
  "timeout",
  /** GitHub answered 403 or 429, its limit for requests without an account. */
  "rate_limited",
  "server_error",
  /** The release has no such file (404). */
  "not_found",
  /** Any other refusal from the release server. */
  "http_error",
  /** The release list or manifest did not read as one. */
  "bad_response",
  /** The release has no build for this platform, or none with a checksum. */
  "no_build",
  /** The download stopped before the whole file arrived. */
  "interrupted",
  /** The download does not match its checksum, or does not unpack (part of it is missing or damaged). */
  "corrupt",
  "permission_denied",
  /** The macOS app runs from where it cannot be replaced: a disk image, App Translocation, another volume. */
  "wrong_location",
  /** The downloaded update and the installed app are on different disks, so the one cannot be moved onto the other. */
  "cross_device",
  "read_only",
  "disk_full",
  /** Another process holds the files being replaced. */
  "file_in_use",
  /** The update downloaded earlier is no longer where the install expects it. */
  "staged_missing",
  /** The app went away without a quit (it was stopped, or Windows shut down) with a downloaded update waiting, and was opened again on the old version. */
  "not_restarted",
  /** The install finished but the app did not come back by itself. */
  "relaunch_missed",
  "unknown",
] as const;

/** What started an install: the user's Restart, closing the app, or opening it with an update still waiting. */
export type InstallTrigger = "restart" | "quit" | "launch";

/** Why an install left the old version in place: the step it stopped at, or what was in its way. */
const INSTALL_STEPS = [
  /** The program that replaces the Windows app never ran. */
  "helper_not_started",
  /** It began and left no result: the system went down, or something ended it. */
  "interrupted",
  /** The app was open again, a second copy was, or a terminal session runs from its folder. */
  "app_in_use",
  /** The app that asked for the install did not exit. */
  "app_still_running",
  "permission_denied",
  "read_only",
  "disk_full",
  "cross_device",
  /** Something else holds a file or folder that has to move. */
  "file_in_use",
  /** The unpacked update is gone. */
  "staged_missing",
  /** The disk cannot exchange two folders in one step, which an install at quit needs. */
  "no_exchange",
  /** The new version went in, and the old one runs from another place. */
  "other_copy",
  "unknown",
] as const;

export type InstallStep = typeof INSTALL_STEPS[number];

export function isInstallStep(value: unknown): value is InstallStep {
  return (INSTALL_STEPS as readonly unknown[]).includes(value);
}

type NotAppliedPrefix = "not_applied" | "quit_not_applied" | "launch_not_applied";

export type UpdateFailureCode =
  | typeof UPDATE_FAILURE_CODES[number]
  /** The app came back on the old version after an install, which the trigger and the step name. */
  | NotAppliedPrefix
  | `${NotAppliedPrefix}_${InstallStep}`;

const NOT_APPLIED: Record<InstallTrigger, NotAppliedPrefix> = {
  restart: "not_applied",
  quit: "quit_not_applied",
  launch: "launch_not_applied",
};

/** The code for an install that did not take: which one it was, and the step it stopped at when that is known. */
export function notAppliedCode(trigger: InstallTrigger, step?: InstallStep): UpdateFailureCode {
  const prefix = NOT_APPLIED[trigger];
  return step ? `${prefix}_${step}` : prefix;
}

export interface UpdateFailure {
  phase: UpdateFailurePhase;
  code: UpdateFailureCode;
}

/** What an HTTP status from the release server means for an update. */
export function httpStatusFailureCode(status: number): UpdateFailureCode {
  if (status === 403 || status === 429) return "rate_limited";
  if (status === 404 || status === 410) return "not_found";
  if (status >= 500) return "server_error";
  return "http_error";
}

const OFFLINE_ERRNO = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  // Bun's fetch
  "ConnectionRefused",
  "FailedToOpenSocket",
  "UnableToConnect",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);
const INTERRUPTED_ERRNO = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "ConnectionClosed"]);

/** The code for an error a step threw, from its system error code first and its message second. */
export function classifyUpdateError(error: unknown): UpdateFailureCode {
  const record = (error && typeof error === "object" ? error : {}) as { code?: unknown; name?: unknown; message?: unknown };
  const message = typeof record.message === "string" ? record.message : typeof error === "string" ? error : "";
  // A system error code, or one named in the message ("Failed to replace app: EACCES: ...").
  const errno = typeof record.code === "string" ? record.code : /\b(E[A-Z]{3,})\b/.exec(message)?.[1] ?? "";
  switch (errno) {
    case "EACCES":
    case "EPERM":
      return "permission_denied";
    case "EROFS":
      return "read_only";
    case "ENOSPC":
    case "EDQUOT":
      return "disk_full";
    case "EBUSY":
    case "ETXTBSY":
      return "file_in_use";
    case "EXDEV":
      return "cross_device";
    case "ETIMEDOUT":
      return "timeout";
  }
  if (OFFLINE_ERRNO.has(errno)) return "offline";
  if (INTERRUPTED_ERRNO.has(errno)) return "interrupted";
  if (record.name === "TimeoutError" || record.name === "AbortError") return "timeout";

  const status = /\b(?:HTTP|returned|status|failed:?)\s*\(?(\d{3})\b/i.exec(message)?.[1];
  if (status) return httpStatusFailureCode(Number(status));
  if (/checksum mismatch|hash mismatch/i.test(message)) return "corrupt";
  if (/zstd|decompress|gunzip|incorrect header|unexpected end of (?:file|data)/i.test(message)) return "corrupt";
  // Bun.Archive on a tar that does not read: cut off, damaged, or none at all.
  // Unpacking says only "ReadError", whatever stopped it.
  if (/\bReadError\b|truncated tar|damaged tar|unrecognized archive format/i.test(message)) return "corrupt";
  if (/timed? ?out/i.test(message)) return "timeout";
  if (/rate limit/i.test(message)) return "rate_limited";
  if (/read-only file system/i.test(message)) return "read_only";
  if (/cross-device/i.test(message)) return "cross_device";
  if (/permission denied|operation not permitted|access is denied/i.test(message)) return "permission_denied";
  if (/no space left|disk full/i.test(message)) return "disk_full";
  if (/resource busy|text file busy|being used by another process/i.test(message)) return "file_in_use";
  if (/connection (?:reset|closed|aborted)|socket hang up|premature close|terminated/i.test(message)) return "interrupted";
  if (/unable to connect|fetch failed|failed to fetch|network|getaddrinfo|could not resolve|certificate/i.test(message)) return "offline";
  if (/invalid update\.json|unexpected .*payload|json/i.test(message)) return "bad_response";
  return "unknown";
}

/** When the failure has no more specific reason: what the step was. */
const PHASE_REASONS: Record<UpdateFailurePhase, string> = {
  check: "check failed",
  download: "download failed",
  verify: "could not verify the download",
  apply: "could not install",
  relaunch: "could not restart",
};

const CODE_REASONS: Partial<Record<UpdateFailureCode, string>> = {
  offline: "no connection",
  timeout: "connection timed out",
  rate_limited: "GitHub rate limit",
  server_error: "release server error",
  not_found: "release server error",
  http_error: "release server error",
  bad_response: "unreadable release data",
  no_build: "no build for this system",
  interrupted: "download interrupted",
  corrupt: "download corrupted",
  permission_denied: "no permission to replace the app",
  wrong_location: "move the app to Applications",
  cross_device: "app and update on different disks",
  read_only: "install folder is read-only",
  disk_full: "disk full",
  file_in_use: "app files in use",
  staged_missing: "downloaded update missing",
};

/** The steps of an install that say why it stopped; after any other the header says it could not install. */
const STEP_REASONS: Partial<Record<InstallStep, string>> = {
  permission_denied: CODE_REASONS.permission_denied,
  read_only: CODE_REASONS.read_only,
  disk_full: CODE_REASONS.disk_full,
  cross_device: CODE_REASONS.cross_device,
  file_in_use: CODE_REASONS.file_in_use,
  app_in_use: CODE_REASONS.file_in_use,
  staged_missing: CODE_REASONS.staged_missing,
};

/**
 * The reason in a few words, in English (the caller translates it), sized
 * for the header: "download interrupted", "no permission to replace the app".
 */
export function updateFailureReason(failure: UpdateFailure): string {
  const step = /^(?:quit_|launch_)?not_applied_(.+)$/.exec(failure.code)?.[1];
  return CODE_REASONS[failure.code] ?? (isInstallStep(step) ? STEP_REASONS[step] : undefined) ?? PHASE_REASONS[failure.phase];
}
