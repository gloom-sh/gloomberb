/**
 * Whether Windows lets this process follow a junction a standard user made, which is what every link
 * to a sibling plugin is (host-link.ts).
 */

/** `ProcessRedirectionTrustPolicy` in Windows' PROCESS_MITIGATION_POLICY. */
const PROCESS_REDIRECTION_TRUST_POLICY = 16;
const CURRENT_PROCESS = -1;
const ENFORCE = 0x1;
const AUDIT = 0x2;

let answer: string | null | undefined;

/** `enforce`, `audit` (only logged), `off`, or `unknown` when Windows does not say. Null on other systems. */
export function redirectionGuard(): string | null {
  if (process.platform !== "win32") return null;
  if (answer !== undefined) return answer;
  answer = "unknown";
  try {
    // Required when asked, not imported: the pane screenshot page bundles the
    // plugin loader for a browser, which has no `bun:ffi`.
    const { dlopen, ptr } = import.meta.require("bun:ffi") as typeof import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      GetProcessMitigationPolicy: { args: ["i64", "i32", "ptr", "u64"], returns: "i32" },
    });
    try {
      const flags = new Uint32Array(1);
      if (kernel32.symbols.GetProcessMitigationPolicy(CURRENT_PROCESS, PROCESS_REDIRECTION_TRUST_POLICY, ptr(flags), 4)) {
        answer = (flags[0]! & ENFORCE) ? "enforce" : (flags[0]! & AUDIT) ? "audit" : "off";
      }
    } finally {
      kernel32.close();
    }
  } catch {
    // Intentional ignore: a Windows without the policy leaves the answer unknown.
  }
  return answer;
}
