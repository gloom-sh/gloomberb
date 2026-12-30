import packageJson from "../package.json" with { type: "json" };

export const VERSION = packageJson.version;

/**
 * The npm package this copy came from: `@gloom-sh/gloom`, or one of the names
 * of earlier releases, `gloomberb` and `@gloom-sh/terminal`, which
 * scripts/publish-npm.sh still publishes.
 */
export const PACKAGE_NAME = packageJson.name;

/** The package's name now. An install of an earlier one switches to it; both have the same `gloom` command. */
export const NPM_PACKAGE = "@gloom-sh/gloom";
