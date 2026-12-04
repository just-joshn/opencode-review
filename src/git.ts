import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

function exitCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

async function git(
  directory: string,
  args: readonly string[],
  signal?: AbortSignal,
) {
  const { stdout } = await exec(
    "git",
    [
      "-c",
      "safe.bareRepository=explicit",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "log.showSignature=false",
      "--no-pager",
      ...args,
    ],
    {
      cwd: directory,
      signal,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  return stdout;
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

export async function mergeBase(
  directory: string,
  branch: string,
  signal?: AbortSignal,
) {
  await git(directory, ["rev-parse", "--git-dir"], signal);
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
    if (exitCode(error) === 1) {
      throw new Error(`No common ancestor for '${branch}' and HEAD.`, {
        cause: error,
      });
    }
    throw error;
  }
}

export async function recentCommits(directory: string, signal?: AbortSignal) {
  const entries = await tryGit(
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
  const refs = await tryGit(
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

const readCommands = new Map<string, readonly string[]>([
  ["status", ["--short", "--untracked-files=all"]],
  ["diff", ["--no-ext-diff", "--no-textconv"]],
  ["show", ["--no-ext-diff", "--no-textconv"]],
  ["log", ["--no-ext-diff", "--no-textconv", "--max-count=100"]],
  ["merge-base", []],
  ["rev-parse", []],
  ["rev-list", []],
  ["ls-files", []],
]);

const readFlags = new Set([
  "--abbrev-ref",
  "--cached",
  "--left-right",
  "--count",
  "--name-only",
  "--name-status",
  "--oneline",
  "--short",
  "--show-toplevel",
  "--staged",
  "--stat",
  "--symbolic-full-name",
  "--verify",
  "--untracked-files=all",
  "--others",
  "--exclude-standard",
  "--no-renames",
  "--no-color",
]);

export async function inspectGit(
  directory: string,
  args: string[],
  signal: AbortSignal,
) {
  const [command, ...parameters] = args;
  if (command === undefined) throw new Error("Unsupported review Git command");
  const defaults = readCommands.get(command);
  if (defaults === undefined) throw new Error("Unsupported review Git command");
  const separator = parameters.indexOf("--");
  const options = separator < 0 ? parameters : parameters.slice(0, separator);
  for (const arg of options) {
    if (
      arg.startsWith("-") &&
      !readFlags.has(arg) &&
      !/^(?:-U|-n|--max-count=)\d{1,3}$/.test(arg)
    ) {
      throw new Error(`Unsupported review Git option: ${arg}`);
    }
  }
  const filters = await tryGit(
    directory,
    [
      "config",
      "--show-scope",
      "--get-regexp",
      String.raw`^filter\..+\.(clean|smudge|process)$`,
    ],
    signal,
  );
  const repositoryFilters = new Set(
    (filters?.split("\n") ?? []).flatMap((line) => {
      const name = /^(?:local|worktree)\s+filter\.(\S+)\.\w+\s/.exec(line)?.[1];
      return name === undefined ? [] : [name];
    }),
  );
  const disabled = [...repositoryFilters].flatMap((name) =>
    ["clean", "smudge", "process", "required"].flatMap((key) => [
      "-c",
      `filter.${name}.${key}=${key === "required" ? "false" : ""}`,
    ]),
  );
  return git(
    directory,
    [...disabled, command, ...defaults, ...parameters],
    signal,
  );
}
