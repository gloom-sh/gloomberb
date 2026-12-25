import { tf } from "../i18n";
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

/** The same a step to a line, each short enough for the command bar of a 120-column terminal. */
export function packageSwitchSteps(release: PackageRelease): string[] | null {
  const commands = packageSwitchCommands(release);
  return commands && [commands.command, tf("Quit, then {command}", { command: commands.remove })];
}
