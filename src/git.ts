import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

function exitCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

const mutationTimeoutMs = 15_000;
const listingTimeoutMs = 5_000;

const baseArguments = [
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "log.showSignature=false",
  "--no-pager",
];

function gitArguments(...args: readonly string[]) {
  return [...baseArguments, ...args];
}

async function git(
  directory: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeout = mutationTimeoutMs,
) {
  const { stdout } = await exec("git", gitArguments(...args), {
    cwd: directory,
    signal,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

async function listGit(
  directory: string,
  args: string[],
  signal?: AbortSignal,
) {
  try {
    const output = (
      await git(directory, args, signal, listingTimeoutMs)
    ).trim();
    return output === "" ? undefined : output;
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return undefined;
  }
}

async function tryGit(directory: string, args: string[], signal?: AbortSignal) {
  try {
    const output = (await git(directory, args, signal)).trim();
    return output === "" ? undefined : output;
  } catch (error) {
    if (signal?.aborted === true || typeof exitCode(error) !== "number")
      throw error;
    return undefined;
  }
}

async function requireWorkTree(directory: string, signal?: AbortSignal) {
  const notRepository = new Error(
    `${JSON.stringify(directory)} is not a git repository`,
  );
  try {
    const inside = await git(
      directory,
      ["rev-parse", "--is-inside-work-tree"],
      signal,
    );
    if (inside.trim() !== "true") throw notRepository;
  } catch (error) {
    if (error === notRepository || exitCode(error) === 128) throw notRepository;
    throw error;
  }
}

export async function mergeBase(
  directory: string,
  branch: string,
  signal?: AbortSignal,
) {
  await requireWorkTree(directory, signal);
  const head = await tryGit(
    directory,
    ["rev-parse", "--verify", "HEAD"],
    signal,
  );
  if (head === undefined) return;
  const ref = await tryGit(
    directory,
    ["rev-parse", "--verify", "--end-of-options", branch],
    signal,
  );
  if (ref === undefined) return;
  const upstream = branch.startsWith("-")
    ? undefined
    : await tryGit(
        directory,
        [
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          `${branch}@{upstream}`,
        ],
        signal,
      );
  let preferred = ref;
  if (upstream !== undefined) {
    const counts = await tryGit(
      directory,
      [
        "rev-list",
        "--left-right",
        "--count",
        "--end-of-options",
        `${branch}...${upstream}`,
      ],
      signal,
    );
    if (Number(counts?.split(/\s+/)[1]) > 0) {
      preferred =
        (await tryGit(
          directory,
          ["rev-parse", "--verify", "--end-of-options", upstream],
          signal,
        )) ?? ref;
    }
  }
  try {
    return (
      await git(directory, ["merge-base", "--", head, preferred], signal)
    ).trim();
  } catch (error) {
    if (typeof exitCode(error) !== "number") throw error;
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String(error.stderr).trim()
        : "";
    throw new Error(
      `git command \`git ${gitArguments("merge-base", "--", head, preferred).join(" ")}\` failed with status exit status: ${String(exitCode(error))}: ${stderr}`,
      { cause: error },
    );
  }
}

export async function recentCommits(directory: string, signal?: AbortSignal) {
  const entries = await listGit(
    directory,
    ["log", "-n", "100", "--format=%H%x00%s"],
    signal,
  );
  return (entries?.split("\n") ?? []).map((row) => {
    const boundary = row.indexOf("\0");
    return { sha: row.slice(0, boundary), title: row.slice(boundary + 1) };
  });
}

export async function localBranches(directory: string, signal?: AbortSignal) {
  const refs = await listGit(
    directory,
    [
      "for-each-ref",
      "--sort=refname",
      "--format=%(refname:short)",
      "refs/heads",
    ],
    signal,
  );
  const names = refs?.split("\n") ?? [];
  const defaultBranch = ["main", "master"].find((name) => names.includes(name));
  return defaultBranch !== undefined
    ? [defaultBranch, ...names.filter((name) => name !== defaultBranch)]
    : names;
}

export function currentBranch(directory: string, signal?: AbortSignal) {
  return listGit(directory, ["branch", "--show-current"], signal);
}
