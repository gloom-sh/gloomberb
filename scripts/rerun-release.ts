/**
 * The decision behind .github/workflows/rerun-release.yml: whether a run of
 * Release, Nightly or Verify Desktop Homebrew Package that ended without
 * passing gets another attempt by itself.
 *
 *   bun scripts/rerun-release.ts <run id> [attempt]            says what it would do, and changes nothing
 *   bun scripts/rerun-release.ts <run id> <attempt> --rerun    does it; for the workflow
 *
 * GitHub gives up on a job it found no machine for after about 15 minutes, and
 * is often short of Macs for hours. Such a job ran no step and carries the
 * annotation NOT_ACQUIRED. When that is all that went wrong, the jobs that did
 * not pass run again, as with `gh run rerun --failed`, until every one of them
 * got a machine or the run is at its last attempt. Anything else that went
 * wrong is for a person to read, so the run is left as it ended.
 *
 * It only ever starts an attempt. It does not edit, publish or delete a tag,
 * a release or its notes.
 */
import { appendFileSync } from "fs";

/** What GitHub writes on a job no machine took. "Due to capacity constraints, ..." is no sign of one: jobs that ran carry it too. */
const NOT_ACQUIRED = /^The job was not acquired by Runner of type hosted\b/;
const CANCELLED_BY_PERSON = /^The run was cancell?ed by @/;
const SUPERSEDED = /^Cancell?ing since a higher priority waiting request\b/;

/** The job of release.yml that publishes, and its step that fails, with nothing uploaded, when a build job made no files. */
export const RELEASE_JOB = "release";
export const RELEASE_FILES_STEP = "Check every release file was built";
/** The jobs that make those files: release.yml calls build-release-assets.yml from its job `build`. */
const BUILD_JOB = /^build \/ /;

interface Watched {
  /** The `name:` of the workflow, which is what the listener's trigger lists. */
  name: string;
  events: string[];
  ref: RegExp;
  /** The last attempt it starts. GitHub allows 50 reruns of a run, and an attempt that gets no machine takes 15 minutes or more. */
  maxAttempts: number;
}

/**
 * By file, because any branch can carry a workflow with one of these names.
 * None of them runs for a pull request.
 */
export const WATCHED: Record<string, Watched> = {
  ".github/workflows/release.yml": { name: "Release", events: ["push"], ref: /^v\d+\.\d+\.\d+$/, maxAttempts: 20 },
  ".github/workflows/nightly.yml": { name: "Nightly", events: ["schedule", "workflow_dispatch"], ref: /^main$/, maxAttempts: 12 },
  ".github/workflows/verify-desktop-homebrew.yml": { name: "Verify Desktop Homebrew Package", events: ["workflow_dispatch"], ref: /^main$/, maxAttempts: 12 },
};
const RELEASE_WORKFLOW = ".github/workflows/release.yml";

/** One attempt of a run, as `actions/runs/<id>/attempts/<n>` answers. */
export interface RunAttempt {
  id: number;
  name: string;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  workflow_id: number;
  head_branch: string | null;
  head_sha: string;
  /** Null when the fork a run came from is gone. */
  head_repository: { full_name: string } | null;
}

export interface AttemptJob {
  id: number;
  name: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string | null }[];
  /** The messages of its annotations; read only for a job that did not pass. */
  annotations: string[];
}

export interface Verdict {
  rerun: boolean;
  /** For the job summary: why the run gets another attempt, or why it does not. */
  reason: string;
  /** The run still lacks a machine and nothing starts it again, so the listener itself fails. */
  stuck?: boolean;
}

const stop = (reason: string): Verdict => ({ rerun: false, reason });
const list = (names: string[]): string => names.map((name) => `\`${name}\``).join(", ");

function didNotPass(job: AttemptJob): boolean {
  return job.conclusion !== "success" && job.conclusion !== "skipped" && job.conclusion !== "neutral";
}

function gotNoMachine(job: AttemptJob): boolean {
  // A step can write any annotation, so only a job that ran none is believed.
  return (job.conclusion === "cancelled" || job.conclusion === "failure")
    && (job.steps ?? []).length === 0
    && job.annotations.some((message) => NOT_ACQUIRED.test(message));
}

/** The release job refusing to publish without the files of a build job that got no machine. It has uploaded nothing by then. */
function refusedToPublish(run: RunAttempt, job: AttemptJob, unserved: AttemptJob[]): boolean {
  if (run.path !== RELEASE_WORKFLOW || job.name !== RELEASE_JOB || job.conclusion !== "failure") return false;
  const wrong = (job.steps ?? []).filter((step) => step.conclusion !== "success" && step.conclusion !== "skipped");
  return wrong.length === 1
    && wrong[0]!.name === RELEASE_FILES_STEP
    && wrong[0]!.conclusion === "failure"
    && unserved.some((other) => BUILD_JOB.test(other.name));
}

/** How the attempt ended, which no longer changes: whether missing machines are all that went wrong in it. */
export function judgeAttempt(repo: string, run: RunAttempt, jobs: AttemptJob[]): Verdict {
  if (run.status !== "completed") return stop("The attempt has not ended yet.");
  if (run.conclusion === "success") return stop("The run passed.");

  const failed = jobs.filter(didNotPass);
  const says = (pattern: RegExp) => failed.some((job) => job.annotations.some((message) => pattern.test(message)));
  // Before anything else, because a cancelled run can hold a job that got no machine as well.
  if (says(SUPERSEDED)) return stop("A newer run took this one's place.");
  if (says(CANCELLED_BY_PERSON)) return stop("A person cancelled the run.");
  if (run.conclusion === "cancelled") return stop("The run was cancelled.");

  const watched = WATCHED[run.path];
  if (!watched || !watched.events.includes(run.event) || run.head_repository?.full_name !== repo || !watched.ref.test(run.head_branch ?? "")) {
    return stop("Only a release of a version tag, a nightly build and the Homebrew check of main are started again, and only in this repository.");
  }

  const unserved = failed.filter(gotNoMachine);
  const others = failed.filter((job) => !unserved.includes(job) && !refusedToPublish(run, job, unserved));
  if (others.length > 0) {
    return stop(`Something other than a missing machine went wrong, in ${list(others.map((job) => job.name))}. That needs a person: look at the run before starting it again.`);
  }
  if (unserved.length === 0) return stop("No job went without a machine.");

  const missing = `GitHub had no machine for ${list(unserved.map((job) => job.name))}, and nothing else went wrong`;
  if (run.run_attempt >= watched.maxAttempts) {
    return {
      rerun: false,
      stuck: true,
      reason: `${missing}, but attempt ${run.run_attempt} was the last of the ${watched.maxAttempts} this starts by itself. To go on, run \`gh run rerun ${run.id} --failed\`.`,
    };
  }
  return { rerun: true, reason: `${missing}. Attempt ${run.run_attempt + 1} of at most ${watched.maxAttempts} comes next.` };
}

/** "unknown" when it could not be read. */
export type ReleaseState = "draft" | "published" | "missing" | "unknown";

/** What can have changed since the attempt ended. */
export interface Standing {
  /** The run's newest attempt. */
  attempt: number;
  /** The newest run of the workflow; for Release, the newest one a tag started. */
  newestRun: { id: number; head_branch: string | null };
  /** Release only: the commit the tag names, null when there is no such tag, and what became of its GitHub release. */
  release: { tagCommit: string | null; state: ReleaseState } | null;
}

/** Whether an attempt that only lacked machines is still wanted. */
export function judgeStanding(run: RunAttempt, standing: Standing): Verdict {
  if (standing.attempt !== run.run_attempt) return stop(`Attempt ${standing.attempt} was started already.`);
  const isRelease = run.path === RELEASE_WORKFLOW;
  if (standing.newestRun.id > run.id) {
    // Publishing the older version last would make it the latest release, and take Homebrew back to it.
    return stop(isRelease
      ? `\`${standing.newestRun.head_branch}\` was tagged since, and \`${run.head_branch}\` must not be published after it.`
      : "A newer run of this workflow exists.");
  }
  if (isRelease) {
    const tag = `\`${run.head_branch}\``;
    if (!standing.release || standing.release.state === "unknown") {
      return { rerun: false, stuck: true, reason: `Could not read whether the GitHub release ${tag} is still a draft.` };
    }
    if (standing.release.tagCommit === null) return stop(`The tag ${tag} was deleted.`);
    if (standing.release.tagCommit !== run.head_sha) return stop(`The tag ${tag} names another commit now.`);
    if (standing.release.state === "missing") return { rerun: false, stuck: true, reason: `The tag ${tag} has no GitHub release any more, not even a draft.` };
    if (standing.release.state === "published") return stop(`The GitHub release ${tag} is published already.`);
  }
  return { rerun: true, reason: "" };
}

/** Runs `gh` once with these arguments and answers what it printed. */
export type Gh = (args: string[]) => Promise<string>;

async function gh(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`gh ${args.slice(0, 4).join(" ")} failed: ${stderr.trim()}`);
  return stdout;
}

const isNotFound = (error: unknown): boolean => error instanceof Error && error.message.includes("HTTP 404");

/** For reads, which are safe to repeat: one failed request must not end a chain of attempts nobody watches. */
async function patientGh(args: string[]): Promise<string> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await gh(args);
    } catch (error) {
      if (tries === 4 || isNotFound(error)) throw error;
      await Bun.sleep(tries * 5_000);
    }
  }
}

async function read<T>(run: Gh, path: string): Promise<T> {
  return JSON.parse(await run(["api", path])) as T;
}

/** The attempt and its jobs, each job that did not pass with its annotations. */
export async function readAttempt(repo: string, id: number, attempt: number, run: Gh = patientGh): Promise<{ run: RunAttempt; jobs: AttemptJob[] }> {
  const base = `repos/${repo}/actions/runs/${id}/attempts/${attempt}`;
  const [attemptRun, listing] = await Promise.all([
    read<RunAttempt>(run, base),
    read<{ total_count: number; jobs: Omit<AttemptJob, "annotations">[] }>(run, `${base}/jobs?per_page=100`),
  ]);
  // A failure on a page nobody read would pass for none.
  if (listing.jobs.length !== listing.total_count) throw new Error(`Read ${listing.jobs.length} of the ${listing.total_count} jobs of run ${id}`);
  const jobs = await Promise.all(listing.jobs.map(async (job): Promise<AttemptJob> => {
    const unread = { ...job, annotations: [] };
    if (!didNotPass(unread)) return unread;
    // A job's id is its check run's.
    const annotations = await read<{ message: string }[]>(run, `repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
    return { ...job, annotations: annotations.map((annotation) => annotation.message) };
  }));
  return { run: attemptRun, jobs };
}

async function readTagCommit(repo: string, tag: string, run: Gh): Promise<string | null> {
  interface Target { object: { type: string; sha: string } }
  try {
    const ref = await read<Target>(run, `repos/${repo}/git/ref/tags/${tag}`);
    // An annotated tag is an object of its own that names the commit.
    return ref.object.type === "tag" ? (await read<Target>(run, `repos/${repo}/git/tags/${ref.object.sha}`)).object.sha : ref.object.sha;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Needs a token that may write contents: GitHub shows a draft to no other, and the release reads as missing. */
async function readReleaseState(repo: string, tag: string, run: Gh): Promise<ReleaseState> {
  const [owner, name] = repo.split("/");
  const answer = await run([
    "api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `tag=${tag}`,
    "-f", "query=query($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){isDraft}}}",
  ]);
  const release = (JSON.parse(answer) as { data: { repository: { release: { isDraft: boolean } | null } } }).data.repository.release;
  if (!release) return "missing";
  return release.isDraft ? "draft" : "published";
}

async function readCurrentAttempt(repo: string, id: number, run: Gh): Promise<number> {
  return (await read<RunAttempt>(run, `repos/${repo}/actions/runs/${id}`)).run_attempt;
}

/** `releaseState` is what the listener's other job read; without it the state is read here. */
export async function readStanding(repo: string, attempt: RunAttempt, releaseState: ReleaseState | null, run: Gh = patientGh): Promise<Standing> {
  const isRelease = attempt.path === RELEASE_WORKFLOW;
  // A dispatch of Release publishes no new version, so it takes no other run's place.
  const newestQuery = `repos/${repo}/actions/workflows/${attempt.workflow_id}/runs?per_page=1${isRelease ? "&event=push" : ""}`;
  const [current, newest, release] = await Promise.all([
    readCurrentAttempt(repo, attempt.id, run),
    read<{ workflow_runs: Standing["newestRun"][] }>(run, newestQuery),
    isRelease
      ? Promise.all([readTagCommit(repo, attempt.head_branch!, run), releaseState ?? readReleaseState(repo, attempt.head_branch!, run)])
      : null,
  ]);
  const newestRun = newest.workflow_runs[0];
  if (!newestRun) throw new Error(`GitHub lists no run of workflow ${attempt.workflow_id}`);
  return {
    attempt: current,
    newestRun: { id: newestRun.id, head_branch: newestRun.head_branch },
    release: release && { tagCommit: release[0], state: release[1] },
  };
}

async function startNextAttempt(repo: string, run: RunAttempt): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      await gh(["api", "--method", "POST", `repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`]);
      return;
    } catch (error) {
      // The request can have gone through although its answer was lost.
      if (await readCurrentAttempt(repo, run.id, patientGh) > run.run_attempt) return;
      if (tries === 3) throw error;
      await Bun.sleep(tries * 20_000);
    }
  }
}

function writeSummary(markdown: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${markdown}\n`);
  console.log(markdown);
}

const titleOf = (run: RunAttempt): string => `${run.name} ${run.head_branch ?? ""}, attempt ${run.run_attempt}`;

/** The dry run: what would have happened when the attempt ended, and what would today. */
async function explain(repo: string, id: number, attempt: number): Promise<void> {
  const { run, jobs } = await readAttempt(repo, id, attempt);
  const ended = judgeAttempt(repo, run, jobs);
  console.log(`${titleOf(run)}, run ${run.id} (dry run, nothing is started)`);
  console.log(`  When it ended: ${ended.rerun ? "RERUN" : "LEAVE"}. ${ended.reason}`);
  if (!ended.rerun) return;
  const now = judgeStanding(run, await readStanding(repo, run, null));
  console.log(`  Today: ${now.rerun ? "RERUN" : "LEAVE"}. ${now.reason}`.trimEnd());
}

async function rerunIfWanted(repo: string, id: number, attempt: number): Promise<Verdict> {
  const { run, jobs } = await readAttempt(repo, id, attempt);
  const ended = judgeAttempt(repo, run, jobs);
  const verdict = ended.rerun
    ? judgeStanding(run, await readStanding(repo, run, parseReleaseState(process.env.RELEASE_STATE)))
    : ended;
  if (verdict.rerun) await startNextAttempt(repo, run);
  writeSummary(verdict.rerun
    ? `### ${titleOf(run)}: started again\n\n${ended.reason}`
    : `### ${titleOf(run)}: not started again\n\n${verdict.reason}`);
  return verdict;
}

function parseReleaseState(value: string | undefined): ReleaseState {
  return value === "draft" || value === "published" || value === "missing" ? value : "unknown";
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const really = args.includes("--rerun");
  const [id, attempt] = args.filter((arg) => arg !== "--rerun").map(Number);
  const isNumber = (value: number | undefined) => value !== undefined && Number.isSafeInteger(value) && value > 0;
  if (!isNumber(id) || !(isNumber(attempt) || (attempt === undefined && !really))) {
    console.error("Usage: bun scripts/rerun-release.ts <run id> [attempt]\n       bun scripts/rerun-release.ts <run id> <attempt> --rerun");
    process.exit(2);
  }
  const repo = process.env.GITHUB_REPOSITORY ?? "gloom-sh/gloomberb";
  if (!really) {
    await explain(repo, id!, attempt ?? await readCurrentAttempt(repo, id!, patientGh));
  } else {
    const verdict = await rerunIfWanted(repo, id!, attempt!).catch((error: Error): Verdict => {
      const reason = `Could not tell, or could not start it: ${error.message}. If only a machine was missing, run \`gh run rerun ${id} --failed\`.`;
      writeSummary(`### Run ${id}, attempt ${attempt}: not started again\n\n${reason}`);
      return { rerun: false, stuck: true, reason };
    });
    if (verdict.stuck) {
      console.error(`::error title=Not started again::${verdict.reason.replaceAll("\n", " ")}`);
      process.exit(1);
    }
  }
}
