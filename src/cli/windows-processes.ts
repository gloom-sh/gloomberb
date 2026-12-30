import { dlopen, ptr } from "bun:ffi";
import { logFailure } from "../utils/log-failure";

export interface WindowsProcess {
  pid: number;
  parent: number;
  /** Empty for a process that Windows does not open for this user: another account's, or one that has just ended. */
  command: string;
}

const SYSTEM_PROCESS_INFORMATION = 5;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const LARGEST_LIST_BYTES = 64 * 1024 * 1024;
/** A UNICODE_STRING (its length in bytes, room, and address) and the longest text it can hold. */
const COMMAND_LINE_BYTES = 16 + 0x10000;

function loadLibraries() {
  return {
    ntdll: dlopen("ntdll.dll", {
      NtQuerySystemInformation: { args: ["i32", "ptr", "u32", "ptr"], returns: "u32" },
      NtQueryInformationProcess: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "u32" },
    }).symbols,
    kernel32: dlopen("kernel32.dll", {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    }).symbols,
  };
}

let libraries: ReturnType<typeof loadLibraries> | undefined;

/**
 * Every running process with its command line, asked of Windows itself: PowerShell and WMI give the same list, but
 * take seconds to start. Null when Windows does not give it.
 */
export function windowsProcessList(): WindowsProcess[] | null {
  try {
    const { ntdll } = libraries ??= loadLibraries();
    let buffer = new BigUint64Array(64 * 1024);
    const needed = new Uint32Array(1);
    for (;;) {
      const status = ntdll.NtQuerySystemInformation(SYSTEM_PROCESS_INFORMATION, ptr(buffer), buffer.byteLength, ptr(needed));
      if (status === 0) break;
      if (status !== STATUS_INFO_LENGTH_MISMATCH || buffer.byteLength >= LARGEST_LIST_BYTES) return null;
      // Room for the processes that start meanwhile.
      buffer = new BigUint64Array(Math.max(buffer.length * 2, Math.ceil(needed[0]! / 8)));
    }
    const list = new DataView(buffer.buffer);
    const commandLine = new BigUint64Array(COMMAND_LINE_BYTES / 8);
    const processes: WindowsProcess[] = [];
    // SYSTEM_PROCESS_INFORMATION on 64-bit Windows, each entry giving the distance to the next.
    for (let at = 0, next = -1; next !== 0; at += next) {
      next = list.getUint32(at, true);
      const pid = Number(list.getBigUint64(at + 80, true));
      processes.push({ pid, parent: Number(list.getBigUint64(at + 88, true)), command: readCommandLine(pid, commandLine) });
    }
    // Without its own command line the list tells nothing of anyone's.
    return processes.some(({ pid, command }) => pid === process.pid && command) ? processes : null;
  } catch (error) {
    logFailure("cli.windows-processes", "List the running processes failed")(error);
    return null;
  }
}

function readCommandLine(pid: number, buffer: BigUint64Array): string {
  const { ntdll, kernel32 } = libraries!;
  const handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return "";
  try {
    const status = ntdll.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, ptr(buffer), buffer.byteLength, null);
    if (status !== 0) return "";
    const bytes = new DataView(buffer.buffer).getUint16(0, true);
    const start = Number(buffer[1]! - BigInt(ptr(buffer)));
    return new TextDecoder("utf-16le").decode(new Uint8Array(buffer.buffer, start, bytes));
  } finally {
    kernel32.CloseHandle(handle);
  }
}
