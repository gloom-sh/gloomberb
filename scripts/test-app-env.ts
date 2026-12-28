import { writeFileSync } from "fs";
import { join } from "path";

export function testAppEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...overrides,
    GLOOMBERB_NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  };
}

export const TEST_BROWSER_PRIVACY_SCRIPT = 'if (navigator.doNotTrack !== "1") Object.defineProperty(navigator, "doNotTrack", { get: () => "1", configurable: true });';

/**
 * Makes `dir` a project with Bun settings of its own: a .env with `variables`,
 * and a bunfig.toml whose preload ends the process with an error. Gloom starts
 * there as it does anywhere else.
 */
export function writeProjectBunSettings(dir: string, variables: Record<string, string>): void {
  const dotenv = Object.entries(variables).map(([name, value]) => `${name}="${value.replaceAll("\\", "/")}"\n`);
  writeFileSync(join(dir, ".env"), dotenv.join(""));
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(dir, "preload.ts"), `console.error("Bun ran the preload of the folder it started in.");\nprocess.exit(97);\n`);
}
