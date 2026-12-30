import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mirrorAssets, terminalAssets } from "./release-assets";
import { RELEASE_FILES_STEP, RELEASE_JOB, WATCHED } from "./rerun-release";

type Permissions = string | Record<string, string> | undefined;
interface Step {
  "continue-on-error"?: boolean;
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Workflow {
  name?: string;
  on?: { workflow_call?: { secrets?: Record<string, unknown> }; workflow_run?: { workflows?: string[] } };
  permissions?: Permissions;
  jobs: Record<string, {
    "continue-on-error"?: boolean;
    "timeout-minutes"?: number;
    permissions?: Permissions;
    environment?: string;
    if?: string;
    needs?: string | string[];
    "runs-on"?: string;
    strategy?: { matrix?: { include?: Array<{ os?: string }> } };
    secrets?: Record<string, string>;
    steps?: Step[];
  }>;
}

function workflowText(name: string): string {
  return readFileSync(resolve(import.meta.dir, `../.github/workflows/${name}.yml`), "utf8");
}

function workflow(name: string): Workflow {
  return Bun.YAML.parse(workflowText(name)) as Workflow;
}

function writes(permissions: Permissions, scope: string): boolean {
  return permissions === "write-all" || (typeof permissions === "object" && permissions[scope] === "write");
}

const release = workflow("release");
const nightly = workflow("nightly");
const build = workflow("build-release-assets");

const check = release.jobs["publish-terminal"]!.steps!.find((step) => step.name === "Check the tag")!;

test.each([
  ["refs/tags/v0.19.0", "v0.19.0", 0],
  ["refs/heads/main", "v0.19.0", 1],
  ["refs/heads/v0.19.0", "v0.19.0", 1],
  ["refs/tags/v0.19.1", "v0.19.0", 1],
  ["refs/tags/v0.19.0-nightly.1", "v0.19.0-nightly.1", 1],
  ["refs/tags/other", "other", 1],
])("npm recovery at %s for %s exits %i", (ref, tag, exitCode) => {
  const result = Bun.spawnSync(["bash", "-e", "-c", check.run!], {
    env: { PATH: process.env.PATH!, GITHUB_REF: ref as string, TAG: tag as string },
    timeout: 5_000,
  });
  expect(result.exitCode).toBe(exitCode);
  if (ref !== `refs/tags/${tag}`) {
    expect(result.stderr.toString()).toContain(`--ref ${tag} -f tag=${tag}`);
  }
});

// A signing environment's branch rule lives outside the repository, so the
// workflows refuse every other ref themselves: a job that takes one starts
// only from main for a nightly build or from a v* tag for a stable release,
// and the homebrew check and the nightly stop any other ref first.
const SIGNING_REF = "${{ (inputs.channel == 'nightly' && github.ref == 'refs/heads/main') || (inputs.channel == 'stable' && startsWith(github.ref, 'refs/tags/v')) }}";
const homebrew = workflow("verify-desktop-homebrew");

test("a job that takes a signing environment starts only from main or, for a stable release, a v* tag", () => {
  const signing = Object.entries(build.jobs).filter(([, job]) => job.environment);
  expect(signing.map(([job]) => job)).toEqual(["build-windows", "desktop-macos", "desktop-windows"]);
  for (const [job, { if: condition }] of signing) expect({ job, condition }).toEqual({ job, condition: SIGNING_REF });
  const homebrewSigning = Object.entries(homebrew.jobs).filter(([, job]) => job.environment);
  expect(homebrewSigning.map(([job]) => job)).toEqual(["verify"]);
  for (const [job, { needs, if: condition }] of homebrewSigning) {
    expect({ job, needs, condition }).toEqual({ job, needs: "main-only", condition: "${{ github.ref == 'refs/heads/main' }}" });
  }
  expect(nightly.jobs.plan!.steps![0]!.name).toBe("Refuse a run from another branch");
});

test.each([
  ["refs/heads/main", 0],
  ["refs/heads/feature", 1],
  ["refs/heads/main-old", 1],
  ["refs/tags/v0.19.0", 1],
  ["refs/pull/1/merge", 1],
])("the homebrew check and the nightly at %s exit %i before a signing job", (ref, exitCode) => {
  const guards = [homebrew.jobs["main-only"]!.steps![0]!, nightly.jobs.plan!.steps![0]!];
  for (const guard of guards) {
    const result = Bun.spawnSync(["bash", "-e", "-c", guard.run!], {
      env: { PATH: process.env.PATH!, GITHUB_REF: ref as string },
      timeout: 5_000,
    });
    expect({ guard: guard.name, exitCode: result.exitCode }).toEqual({ guard: guard.name, exitCode });
  }
});

// The jobs that publish trust a file only when an attestation signed as
// build-release-assets.yml names it. A job that runs registry plugins and could
// sign one would make that check worthless.
test("only the build jobs can sign attestations, and never the job that runs registry plugins", () => {
  for (const [name, caller] of [["release", release], ["nightly", nightly]] as const) {
    for (const [job, { permissions }] of Object.entries(caller.jobs)) {
      expect({ job: `${name}/${job}`, attests: writes(permissions ?? caller.permissions, "attestations") })
        .toEqual({ job: `${name}/${job}`, attests: job === "build" });
    }
    const plugins = caller.jobs["registry-plugins"]!.permissions ?? caller.permissions;
    expect(writes(plugins, "id-token")).toBe(false);
  }
  const load = workflow("load-registry-plugins");
  for (const permissions of [load.permissions, ...Object.values(load.jobs).map((job) => job.permissions)]) {
    expect(writes(permissions, "id-token") || writes(permissions, "attestations")).toBe(false);
  }
});

test("each build job attests the files it uploads for publishing right before the upload, which runs only when every step passed", () => {
  for (const [job, { permissions, steps = [] }] of Object.entries(build.jobs)) {
    expect({ job, permissions }).toMatchObject({ job, permissions: { "id-token": "write", attestations: "write" } });
    const uploads = steps.flatMap((step, index) => (step.uses?.startsWith("actions/upload-artifact@") ? [{ step, index }] : []));
    // The jobs that publish download gloomberb-* and the catalog snapshot only; the build matrix names its assets gloomberb-*.
    const published = uploads.filter(({ step }) => /^(gloomberb-|catalog-snapshot$|\$\{\{ matrix\.asset \}\}$)/.test(String(step.with?.name)));
    expect({ job, published: published.length }).toEqual({ job, published: 1 });
    const { step: upload, index } = published[0]!;
    const attest = steps[index - 1]!;
    expect({ job, attest: attest.uses?.split("@")[0], subject: attest.with?.["subject-path"], if: attest.if, uploadIf: upload.if })
      .toEqual({ job, attest: "actions/attest", subject: upload.with?.path, if: undefined, uploadIf: undefined });
  }
});

// Windows blocks an unsigned program with no way past it. Signing stays off
// until the signing environment names a certificate profile, so no pull
// request runs it: this holds its place. Every job that builds for Windows
// takes the environment the macOS app is signed in, sets signing up before
// its build signs, and checks what it ships before attesting it.
test("every Windows build signs in the signing environment and checks its files are signed before attesting them", () => {
  const windows = Object.entries(build.jobs).filter(([, job]) =>
    [job["runs-on"], ...(job.strategy?.matrix?.include ?? []).map((entry) => entry.os)].some((os) => os?.startsWith("windows")));
  expect(windows.map(([job]) => job)).toEqual(["build-windows", "desktop-windows"]);
  for (const [job, { environment, steps = [] }] of windows) {
    expect({ job, environment }).toEqual({ job, environment: build.jobs["desktop-macos"]!.environment });
    const setup = steps.findIndex((step) => step.uses === "./.github/actions/windows-signing");
    const built = steps.findIndex((step) => /scripts\/build\.ts|build-windows-desktop-package\.ps1/.test(step.run ?? ""));
    const checked = steps.findIndex((step) => step.run?.startsWith("bun scripts/windows-signing.ts check "));
    const attested = steps.findIndex((step) => step.uses?.startsWith("actions/attest@"));
    expect({ job, order: setup !== -1 && setup < built && built < checked && checked < attested }).toEqual({ job, order: true });
    expect({ job, checkIf: steps[checked]!.if }).toEqual({ job, checkIf: `\${{ steps.${steps[setup]!.id}.outputs.enabled == 'true' }}` });
  }
});

// A called workflow reads a secret, even one its job's environment holds, only
// when the caller passes it by name; one not passed is an empty string, with
// no error, and a release would sign with nothing.
test("both callers pass every secret the build workflow reads", () => {
  const read = [...new Set([...workflowText("build-release-assets").matchAll(/\bsecrets\.([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]!))].sort();
  expect(read).toEqual(expect.arrayContaining(["AZURE_CLIENT_ID", "AZURE_TENANT_ID"]));
  expect(Object.keys(build.on?.workflow_call?.secrets ?? {}).sort()).toEqual(read);
  for (const [name, caller] of [["release", release], ["nightly", nightly]] as const) {
    const passed = caller.jobs.build!.secrets ?? {};
    expect({ name, passed }).toEqual({ name, passed: Object.fromEntries(read.map((secret) => [secret, `\${{ secrets.${secret} }}`])) });
  }
});

test("the jobs that publish download only the builds and check every file before anything uploads", () => {
  for (const [name, steps, upload] of [
    ["release", release.jobs.release!.steps!, "upload"],
    ["nightly", nightly.jobs.publish!.steps!, "draft"],
  ] as const) {
    const download = steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"));
    const checked = steps.findIndex((step) => step.run === "bun scripts/check-built-files.ts dist");
    const uploaded = steps.findIndex((step) => step.id === upload);
    expect({ name, pattern: steps[download]!.with?.pattern, checkIf: steps[checked]?.if })
      .toEqual({ name, pattern: "gloomberb-*", checkIf: undefined });
    expect(download).toBeLessThan(checked);
    expect(checked).toBeLessThan(uploaded);
    // The release also takes the snapshot the npm package carries, a file of its own that no release asset or nightly
    // file shares a folder with, matched to its attestation before anything is uploaded or published to npm: a
    // snapshot that fails that leaves the draft a draft instead of a release with no package.
    const downloads = steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"));
    expect(downloads.map((step) => step.with?.pattern ?? step.with?.name)).toEqual(name === "release" ? ["gloomberb-*", "catalog-snapshot"] : ["gloomberb-*"]);
    if (name === "release") {
      const snapshot = steps.indexOf(downloads[1]!);
      const snapshotChecked = steps.findIndex((step) => step.run === "bun scripts/check-built-files.ts catalog-snapshot");
      const copied = steps.findIndex((step) => step.run?.startsWith("cp catalog-snapshot/catalog-snapshot.json "));
      const publishes = steps.flatMap((step, position) => (step.run?.includes("npm publish") ? [position] : []));
      expect(publishes.length).toBeGreaterThan(0);
      expect(steps[snapshotChecked]?.if).toBeUndefined();
      expect(snapshot).toBeLessThan(snapshotChecked);
      expect(snapshotChecked).toBeLessThan(uploaded);
      expect(snapshotChecked).toBeLessThan(copied);
      for (const position of publishes) expect(copied).toBeLessThan(position);
    }
  }
});

// Installed updaters look for gloomberb-<os>-<arch>.gz and newer ones for gloom-* first. The copies carry names no
// build attested, so they come after the check that refuses such a file, and before the checksums the installers need.
test("the jobs that publish carry every terminal binary under both names, copied between the file checks and the checksums", () => {
  const assets = terminalAssets(workflowText("build-release-assets"));
  for (const [name, steps, upload] of [
    ["release", release.jobs.release!.steps!, "upload"],
    ["nightly", nightly.jobs.publish!.steps!, "draft"],
  ] as const) {
    const copies = steps.findIndex((step) => step.name === "Name the terminal binaries for Gloom as well");
    const checked = steps.findLastIndex((step) => step.run?.startsWith("bun scripts/check-built-files.ts "));
    const uploaded = steps.findIndex((step) => step.id === upload);
    expect({ name, copyIf: steps[copies]?.if, order: checked < copies && copies < uploaded }).toEqual({ name, copyIf: undefined, order: true });
    if (name === "release") {
      const checksums = steps.findIndex((step) => step.run?.includes("sha256sum"));
      expect(copies < checksums && checksums < uploaded).toBe(true);
    }

    const dist = mkdtempSync(join(tmpdir(), "gloom-release-names-"));
    try {
      for (const asset of assets) writeFileSync(join(dist, asset), asset);
      writeFileSync(join(dist, "stable-win-x64-update.json"), "{}");
      const result = Bun.spawnSync(["bash", "-e", "-c", steps[copies]!.run!], { cwd: dist, env: { PATH: process.env.PATH! }, timeout: 5_000 });
      expect({ name, exitCode: result.exitCode }).toEqual({ name, exitCode: 0 });
      const copied = assets.map((asset) => asset.replace(/^gloomberb-/, "gloom-"));
      expect(readdirSync(dist).sort()).toEqual([...assets, ...copied, "stable-win-x64-update.json"].sort());
      for (const [index, copy] of copied.entries()) expect(readFileSync(join(dist, copy), "utf8")).toBe(assets[index]!);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  }
});

test("the mirror carries only the seven Gloom aliases and five desktop downloads", () => {
  const aliases = terminalAssets(workflowText("build-release-assets")).map((name) => name.replace(/^gloomberb-/, "gloom-"));
  expect(aliases).toHaveLength(7);
  expect(mirrorAssets().sort()).toEqual([
    ...aliases,
    "stable-macos-arm64-Gloom.app.zip",
    "stable-macos-arm64-Gloom.dmg",
    "stable-win-x64-GloomSetup.exe",
    "stable-macos-arm64-Gloom.app.tar.zst",
    "stable-win-x64-Gloom.tar.zst",
  ].sort());
});

test("only the upload after publication or a verified mirror-only repair gets mirror credentials", () => {
  const steps = release.jobs.release!.steps!;
  const repair = release.jobs["repair-mirror"]!;
  expect(repair.environment).toBe("release");
  expect(repair.permissions).toEqual({ contents: "read" });
  expect(repair.if).toContain("github.event_name == 'workflow_dispatch' && inputs.mirror_only");
  expect(release.jobs["publish-terminal"]!.if).toContain("!inputs.mirror_only");
  const uploads = Object.values(release.jobs).flatMap((job) => job.steps ?? [])
    .filter((step) => JSON.stringify(step).includes("secrets.RELEASE_MIRROR_"));
  expect(uploads).toEqual([steps.at(-1)!, repair.steps!.at(-1)!]);
  expect(uploads[0]!.if).toContain("steps.upload.outcome == 'success'");
  expect(repair.steps!.at(-2)!.run).toBe("bun scripts/release-mirror.ts prepare");
  expect(uploads[1]!.if).toBeUndefined();
  for (const step of uploads) {
    expect(step.run).toContain("bun scripts/release-mirror.ts upload");
    expect(step.env).not.toHaveProperty("GH_TOKEN");
  }
  expect(workflowText("nightly")).not.toContain("release-mirror");
});

test("repair has time for four rounds and propagates incomplete uploads, crashes and timeouts", () => {
  const automatic = release.jobs.release!.steps!.at(-1)!;
  const job = release.jobs["repair-mirror"]!;
  const repair = job.steps!.at(-1)!;
  expect(job["continue-on-error"]).toBeFalsy();
  expect(repair["continue-on-error"]).toBeFalsy();
  const seconds = Number(repair.run!.match(/(\d+)s bun /)?.[1]);
  expect(seconds).toBeGreaterThan(Math.ceil(mirrorAssets().length / 3) * (45 + 60 + 10));
  expect(job["timeout-minutes"]! * 60).toBeGreaterThanOrEqual(seconds + 300);
  expect(automatic.run).toContain("120s bun ");

  for (const code of [0, 1, 42, 124]) {
    const run = (step: Step) => Bun.spawnSync(["bash", "-e", "-c", `timeout() { return ${code}; }\n${step.run}`], {
      env: { PATH: process.env.PATH! }, timeout: 5_000,
    });
    expect(run(repair).exitCode).toBe(code);
    const published = run(automatic);
    expect(published.exitCode).toBe(0);
    expect(published.stdout.toString().includes("::warning")).toBe(code !== 0);
  }
});

// A step gated on an output nobody sets never runs, and the nightly would quietly stop publishing.
test("the nightly rechecks main's workflows right before the draft, and only the steps that create or publish one wait on it", () => {
  const steps = nightly.jobs.publish!.steps!;
  const recheck = steps.findIndex((step) => step.id === "workflows");
  expect(steps[recheck]?.run).toBe("bun run scripts/nightly.ts check-workflows");
  expect(steps[recheck]?.if).toBeUndefined();
  expect(steps.findIndex((step) => step.id === "draft")).toBe(recheck + 1);

  // The cleanup of a failed draft is the one step that must not wait on it.
  const after = steps.slice(recheck + 1).filter((step) => step.run !== "bun run scripts/nightly.ts drop-draft");
  expect(after.map((step) => step.name)).toEqual(["Upload the draft", "Publish the prerelease", "Prune old nightly builds"]);
  for (const step of after) {
    expect({ name: step.name, if: step.if }).toEqual({ name: step.name, if: "${{ steps.workflows.outputs.current == 'true' }}" });
  }
});

// The release and every check that builds the Windows installer compile it
// with the one pinned Inno Setup, so no check passes on a compiler the
// release does not ship with.
test("every job that builds the Windows installer installs the pinned Inno Setup first, and nothing installs another", () => {
  const action = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../.github/actions/inno-setup/action.yml"), "utf8")) as { runs: { steps: Step[] } };
  const install = action.runs.steps.find((step) => step.name === "Install Inno Setup")!;
  expect(install.env?.INNO_SETUP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  expect(install.env?.INNO_SETUP_SHA256).toMatch(/^[0-9a-f]{64}$/);
  expect(install.run).toContain("https://github.com/jrsoftware/issrc/releases/download/$Tag/$Name");
  expect(install.run).toContain("if ($Hash -cne $env:INNO_SETUP_SHA256) { throw");
  expect(install.run).not.toMatch(/\bchoco\b/);

  const builders: string[] = [];
  for (const file of readdirSync(resolve(import.meta.dir, "../.github/workflows")).filter((name) => name.endsWith(".yml"))) {
    for (const [job, { steps = [] }] of Object.entries(workflow(file.slice(0, -".yml".length)).jobs)) {
      const where = `${file} ${job}`;
      const installs = steps.filter((step) => /\binnosetup\b|\biscc(\.exe)?\b/i.test(step.run ?? ""));
      expect({ where, installs }).toEqual({ where, installs: [] });
      const built = steps.findIndex((step) => step.run?.includes("build-windows-installer.ps1"));
      if (built === -1) continue;
      builders.push(where);
      const pinned = steps.findIndex((step) => step.uses === "./.github/actions/inno-setup");
      expect({ where, pinnedFirst: pinned !== -1 && pinned < built }).toEqual({ where, pinnedFirst: true });
    }
  }
  expect(builders).toEqual(expect.arrayContaining([
    "build-release-assets.yml desktop-windows",
    "desktop-shell-check.yml windows",
    "verify-windows.yml desktop",
    "windows-desktop-check.yml build",
  ]));
});

// It runs with write access after runs of other workflows, so what it can do is held here.
test("the listener that reruns a release takes no secret and nothing from the run, and no job of it can both start runs and write contents", () => {
  const listener = workflow("rerun-release");
  expect(Object.keys(listener.on ?? {})).toEqual(["workflow_run"]);
  expect(workflowText("rerun-release")).not.toMatch(/\bsecrets\b/);
  expect(listener.permissions).toEqual({});
  const { draft, rerun, ...others } = listener.jobs;
  expect(others).toEqual({});
  expect([draft!.environment, rerun!.environment]).toEqual([undefined, undefined]);
  expect(draft!.permissions).toEqual({ contents: "write" });
  expect(draft!.steps!.filter((step) => step.uses)).toEqual([]);
  expect(rerun!.permissions).toEqual({ actions: "write", checks: "read", contents: "read" });
  // The checkout names no ref: in a workflow_run job that is the default branch.
  expect(rerun!.steps!.filter((step) => step.uses).map((step) => [step.uses!.split("@")[0], step.with])).toEqual([
    ["actions/checkout", { "persist-credentials": false }],
    ["./.github/actions/setup-bun", { install: "false" }],
  ]);
});

// A renamed workflow or step would leave releases waiting for a person again, with nothing failing to say so.
test("the listener hears every workflow its script knows, and the release job still refuses to publish at the step it looks for", () => {
  expect(workflow("rerun-release").on?.workflow_run?.workflows).toEqual(Object.values(WATCHED).map(({ name }) => name));
  for (const [path, { name, events }] of Object.entries(WATCHED)) {
    const watched = workflow(path.replace(/^\.github\/workflows\/(.+)\.yml$/, "$1"));
    expect({ path, name: watched.name }).toEqual({ path, name });
    expect(Object.keys(watched.on ?? {})).toEqual(expect.arrayContaining(events));
  }
  const steps = release.jobs[RELEASE_JOB]!.steps!;
  // Before that step the job only checks out, downloads and sets up Bun, so its failure there leaves nothing behind.
  expect(steps.slice(0, steps.findIndex((step) => step.name === RELEASE_FILES_STEP)).map((step) => step.uses?.split("@")[0])).toEqual([
    "actions/checkout", "actions/download-artifact", "./.github/actions/setup-bun",
  ]);
});
