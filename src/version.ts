import packageJson from "../package.json" with { type: "json" };

export const VERSION = packageJson.version;

/**
 * The npm package this copy came from: `@gloom-sh/gloom`, or `gloomberb` and
 * `@gloom-sh/terminal`, which earlier releases were published under.
 */
export const PACKAGE_NAME = packageJson.name;

/**
 * The package new releases are published under. An install of an earlier
 * name switches to it; both install the same `gloom` command.
 */
export const NPM_PACKAGE = "@gloom-sh/gloom";
