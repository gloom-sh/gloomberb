import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { checkoutRegistryPlugin, linkInstallFolders, registryCheckoutFolder } from "./registry-plugins";

const root = mkdtempSync(join(tmpdir(), "gloom-registry-checkout-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// A plugin whose first commit is the one the registry reviewed, and whose
// default branch has moved on since.
const source = join(root, "source");
git(["init", "--quiet", "--initial-branch=main", source], root);
const commit = (message: string) => {
  git(["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", message], source);
  return git(["rev-parse", "HEAD"], source);
};
const reviewed = commit("reviewed");
commit("not reviewed");
const url = `file://${source}`;

let checkouts = 0;
const nextDir = () => join(root, `checkout-${++checkouts}`);

describe("checkoutRegistryPlugin", () => {
  test("lands on the commit the registry reviewed, whatever the default branch holds now", () => {
    const dir = nextDir();
    checkoutRegistryPlugin({ ref: "main", commit: reviewed.toUpperCase() }, url, dir);
    expect(git(["rev-parse", "HEAD"], dir)).toBe(reviewed);
  });

  test("refuses an abbreviated commit, and leaves nothing behind when the commit is not there", () => {
    const abbreviated = nextDir();
    expect(() => checkoutRegistryPlugin({ ref: "main", commit: reviewed.slice(0, 7) }, url, abbreviated)).toThrow("full 40-character");
    expect(existsSync(abbreviated)).toBe(false);

    const missing = nextDir();
    expect(() => checkoutRegistryPlugin({ commit: "1".repeat(40) }, url, missing)).toThrow();
    expect(existsSync(missing)).toBe(false);
  });
});

// Two owners can each list a plugin of one name. Checked out under that name
// alone, the second would land in the first one's folder and be checked as it.
describe("registry checkout folders", () => {
  test("each owner's plugin has a folder of its own, and the first listed answers to the name a sibling imports", () => {
    expect(registryCheckoutFolder("gloom-sh/gloom-ibkr")).toBe("gloom-sh__gloom-ibkr");
    expect(registryCheckoutFolder("someone-else/gloom-ibkr")).not.toBe(registryCheckoutFolder("gloom-sh/gloom-ibkr"));

    const dir = join(root, "plugins");
    mkdirSync(dir);
    const checkouts = ["gloom-sh", "someone-else"].map((owner) => {
      const checkout = { id: owner, dir: join(dir, registryCheckoutFolder(`${owner}/gloom-ibkr`)), installName: "gloom-ibkr" };
      mkdirSync(checkout.dir);
      writeFileSync(join(checkout.dir, "owner"), owner);
      return checkout;
    });
    linkInstallFolders(dir, checkouts);
    // Again, as a run that reuses saved checkouts does.
    linkInstallFolders(dir, checkouts);

    expect(checkouts.map((checkout) => readFileSync(join(checkout.dir, "owner"), "utf8"))).toEqual(["gloom-sh", "someone-else"]);
    expect(readFileSync(join(dir, "gloom-ibkr", "owner"), "utf8")).toBe("gloom-sh");
  });
});
