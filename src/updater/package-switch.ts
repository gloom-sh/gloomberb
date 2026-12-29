import { tf } from "../i18n";
import { NPM_PACKAGE, PACKAGE_NAME } from "../version";
import type { ReleaseInfo } from "./index";

type PackageRelease = Pick<ReleaseInfo, "version" | "updateAction">;

/** The two commands that update a package install on Windows, or null for an install that updates another way. */
function packageSwitchCommands({ updateAction }: PackageRelease): { command: string; remove: string } | null {
  if (updateAction.kind !== "manual" || !updateAction.remove) return null;
  return { command: updateAction.command, remove: updateAction.remove };
}

export function packageSwitchText(release: PackageRelease): string | null {
  const commands = packageSwitchCommands(release);
  return commands && tf("v{version} available. In PowerShell run {command}, then quit Gloom and run {remove}", {
    version: release.version,
    ...commands,
  });
}

/** The package an install of an earlier name moves to with its next update, or null for one that has it already. */
export const PACKAGE_TO_SWITCH_TO = PACKAGE_NAME === NPM_PACKAGE ? null : NPM_PACKAGE;

/**
 * How to update any package install by hand, a step to a line: at most two, which is what a command bar row has, each
 * short enough for the command bar of a 120-column terminal.
 */
export function packageUpdateSteps(release: PackageRelease): string[] | null {
  const commands = packageSwitchCommands(release);
  if (commands) return [commands.command, tf("Quit, then {command}", { command: commands.remove })];
  return release.updateAction.kind === "manual" ? release.updateAction.command.split(" && ") : null;
}
