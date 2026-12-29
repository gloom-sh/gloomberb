import { describe, expect, test } from "bun:test";
import {
  judgeAttempt,
  judgeStanding,
  readAttempt,
  readStanding,
  RELEASE_FILES_STEP,
  RELEASE_JOB,
  type AttemptJob,
  type Gh,
  type RunAttempt,
  type Standing,
} from "./rerun-release";
import recorded from "./rerun-release.fixture.json";

// GitHub's answers for runs of this repository, by the path they were read
// from, with only the fields the script reads. Steps that passed are cut, bar
// the first of a job.
const REPO = "gloom-sh/gloomberb";
const answers = recorded as Record<string, unknown>;
const github: Gh = async (args) => {
  const path = args[1]!;
  if (!(path in answers)) throw new Error(`gh api ${path} failed: gh: Not Found (HTTP 404)`);
  return JSON.stringify(answers[path]);
};
const judge = async (id: number, attempt: number) => {
  const { run, jobs } = await readAttempt(REPO, id, attempt, github);
  return judgeAttempt(REPO, run, jobs);
};

describe("how an attempt ended", () => {
  test.each([
    // The release job refused to publish without the Mac app: a result of the missing machine, not a second failure.
    ["the release that refused to publish", 51418916859, 6, "`build / desktop-macos`, and nothing else went wrong. Attempt 7 of at most 20"],
    ["a release whose plugin check got no Macs", 51544081266, 1, "`registry-plugins / load (gloomberb-darwin-arm64)`, `registry-plugins / load (gloomberb-darwin-x64)`, and nothing else went wrong. Attempt 2 of at most 20"],
    ["a nightly", 51392514073, 1, "`build / desktop-macos`, and nothing else went wrong. Attempt 2 of at most 12"],
    ["the Homebrew check", 51342523897, 1, "`verify`, and nothing else went wrong. Attempt 2 of at most 12"],
  ])("%s is started again", async (_, id, attempt, reason) => {
    const verdict = await judge(id, attempt);
    expect(verdict.rerun).toBe(true);
    expect(verdict.reason).toContain(reason);
  });

  test.each([
    // Both hold a Mac job that got no machine too, but somebody cancelled the jobs still waiting.
    ["a release a person cancelled", 51418916859, 1, "A person cancelled the run."],
    ["its next attempt, cancelled as well", 51418916859, 2, "A person cancelled the run."],
    // One of these waited for a Mac with the "Due to capacity constraints" notice, which is no sign that it got none.
    ["a run a newer one replaced", 50087831984, 1, "A newer run took this one's place."],
    ["the run after it, replaced too", 50088862800, 1, "A newer run took this one's place."],
    // The Windows build failed for real in the same attempt that got no Mac.
    ["a real build failure beside a missing machine", 49835337304, 1, "Something other than a missing machine went wrong, in `build / desktop-windows`."],
    ["a failure with no machine missing", 49153596794, 1, "Something other than a missing machine went wrong, in `publish`."],
    ["a run that passed", 51544081266, 3, "The run passed."],
  ])("%s is left alone", async (_, id, attempt, reason) => {
    const verdict = await judge(id, attempt);
    expect(verdict.rerun).toBe(false);
    expect(verdict.reason).toStartWith(reason);
  });

  const refused = () => readAttempt(REPO, 51418916859, 6, github);
  const withRelease = (jobs: AttemptJob[], change: Partial<AttemptJob>) =>
    jobs.map((job) => (job.name === RELEASE_JOB ? { ...job, ...change } : job));

  test("a release job that failed anywhere else, or with every build served, needs a person", async () => {
    const { run, jobs } = await refused();
    const failedAt = (...names: string[]) => withRelease(jobs, { steps: names.map((name) => ({ name, conclusion: "failure" })) });
    expect(judgeAttempt(REPO, run, failedAt(RELEASE_FILES_STEP)).rerun).toBe(true);
    // The upload publishes, so from there on an attempt may have left something behind.
    expect(judgeAttempt(REPO, run, failedAt("Upload assets to GitHub release")).rerun).toBe(false);
    expect(judgeAttempt(REPO, run, failedAt(RELEASE_FILES_STEP, "Publish to npm")).rerun).toBe(false);
    expect(judgeAttempt(REPO, run, failedAt()).rerun).toBe(false);
    expect(judgeAttempt(REPO, run, withRelease(jobs, { conclusion: "timed_out" })).rerun).toBe(false);
    // Files are missing although no build went without a machine, only a plugin check.
    const served = jobs.map((job) => (job.name === "build / desktop-macos" ? { ...job, name: "registry-plugins / load (gloomberb-darwin-arm64)" } : job));
    expect(judgeAttempt(REPO, run, served).rerun).toBe(false);
  });

  test("a job that ran a step is not believed to have got no machine", async () => {
    const { run, jobs } = await refused();
    const ran = jobs.map((job) => (job.name === "build / desktop-macos" ? { ...job, steps: [{ name: "Set up job", conclusion: "success" }] } : job));
    expect(judgeAttempt(REPO, run, ran).rerun).toBe(false);
  });

  test("the last attempt says how to go on, and fails the listener", async () => {
    const { run, jobs } = await refused();
    expect(judgeAttempt(REPO, { ...run, run_attempt: 19 }, jobs).rerun).toBe(true);
    const last = judgeAttempt(REPO, { ...run, run_attempt: 20 }, jobs);
    expect(last).toMatchObject({ rerun: false, stuck: true });
    expect(last.reason).toContain("attempt 20 was the last of the 20 this starts by itself. To go on, run `gh run rerun 51418916859 --failed`.");
  });

  // The trigger matches a workflow by its name, which any branch or pull request can give one.
  test.each([
    ["a pull request", { event: "pull_request" }],
    ["a fork", { head_repository: { full_name: "someone/gloomberb" } }],
    ["a fork that is gone", { head_repository: null }],
    ["another workflow with the name Release", { path: ".github/workflows/other.yml" }],
    ["a dispatch of Release", { event: "workflow_dispatch" }],
    ["a branch", { head_branch: "main" }],
    ["a nightly tag pushed by hand", { head_branch: "v0.21.8-nightly.20261223.90.g0123456" }],
    ["a run somebody cancelled before a job said so", { conclusion: "cancelled" }],
    ["an attempt still going", { status: "in_progress", conclusion: null }],
  ] satisfies [string, Partial<RunAttempt>][])("%s is never started again", async (_, change) => {
    const { run, jobs } = await refused();
    expect(judgeAttempt(REPO, run, jobs).rerun).toBe(true);
    expect(judgeAttempt(REPO, { ...run, ...change }, jobs).rerun).toBe(false);
  });

  test("a job list that is cut short stops the listener instead of passing for no failure", async () => {
    const cut: Gh = async (args) => (args[1]!.includes("/jobs?") ? JSON.stringify({ total_count: 101, jobs: [] }) : github(args));
    await expect(readAttempt(REPO, 51418916859, 6, cut)).rejects.toThrow("Read 0 of the 101 jobs");
  });
});

describe("whether the attempt is still wanted", () => {
  const release = answers[`repos/${REPO}/actions/runs/51418916859/attempts/6`] as RunAttempt;
  const nightly = answers[`repos/${REPO}/actions/runs/51392514073/attempts/1`] as RunAttempt;
  const now = (change: Partial<Standing> = {}): Standing => ({
    attempt: 6,
    newestRun: { id: release.id, head_branch: release.head_branch },
    release: { tagCommit: release.head_sha, state: "draft" },
    ...change,
  });

  test("a release is, while its tag names the same commit and it is a draft", () => {
    expect(judgeStanding(release, now()).rerun).toBe(true);
    for (const [change, reason] of [
      [{ release: { tagCommit: null, state: "draft" } }, "The tag `v0.21.7` was deleted."],
      [{ release: { tagCommit: nightly.head_sha, state: "draft" } }, "The tag `v0.21.7` names another commit now."],
      [{ release: { tagCommit: release.head_sha, state: "published" } }, "The GitHub release `v0.21.7` is published already."],
      [{ attempt: 7 }, "Attempt 7 was started already."],
      [{ newestRun: { id: release.id + 1, head_branch: "v0.21.8" } }, "`v0.21.8` was tagged since, and `v0.21.7` must not be published after it."],
    ] satisfies [Partial<Standing>, string][]) {
      expect(judgeStanding(release, now(change))).toEqual({ rerun: false, reason });
    }
  });

  test("a release with no draft, or whose state could not be read, is not started again, and fails the listener", () => {
    for (const state of ["missing", "unknown"] as const) {
      expect(judgeStanding(release, now({ release: { tagCommit: release.head_sha, state } }))).toMatchObject({ rerun: false, stuck: true });
    }
    expect(judgeStanding(release, now({ release: null }))).toMatchObject({ rerun: false, stuck: true });
  });

  test("a nightly is, until a newer one exists", () => {
    const standing = now({ attempt: 1, newestRun: { id: nightly.id, head_branch: "main" }, release: null });
    expect(judgeStanding(nightly, standing).rerun).toBe(true);
    expect(judgeStanding(nightly, { ...standing, newestRun: { id: nightly.id + 1, head_branch: "main" } }))
      .toEqual({ rerun: false, reason: "A newer run of this workflow exists." });
  });

  test("an annotated tag is followed to its commit, and a deleted one is told from a failed read", async () => {
    const asked: string[] = [];
    const serve = (tag: () => unknown): Gh => async ([, path]) => {
      asked.push(path!);
      if (path!.includes("/git/ref/tags/")) return JSON.stringify(tag());
      if (path!.includes("/git/tags/")) return JSON.stringify({ object: { type: "commit", sha: release.head_sha } });
      if (path!.includes("/runs?")) return JSON.stringify({ workflow_runs: [{ id: release.id, head_branch: "v0.21.7" }] });
      return JSON.stringify(release);
    };
    const annotated = serve(() => ({ object: { type: "tag", sha: "f".repeat(40) } }));
    expect(await readStanding(REPO, release, "draft", annotated)).toEqual(now());
    // A dispatch of Release publishes no new version, so it does not count as a newer run.
    expect(asked).toContain(`repos/${REPO}/actions/workflows/${release.workflow_id}/runs?per_page=1&event=push`);

    const gone = serve(() => { throw new Error("gh api failed: gh: Not Found (HTTP 404)"); });
    expect((await readStanding(REPO, release, "draft", gone)).release?.tagCommit).toBeNull();
    const broken = serve(() => { throw new Error("gh api failed: gh: Bad Gateway (HTTP 502)"); });
    await expect(readStanding(REPO, release, "draft", broken)).rejects.toThrow("HTTP 502");
  });
});
