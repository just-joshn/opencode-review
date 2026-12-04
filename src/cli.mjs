#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { cliArguments } from "./arguments.mjs";

const exec = promisify(execFile);
const errorResponse = z.object({
  message: z.string().optional(),
  type: z.string().optional(),
});
const sessionResponse = z.object({
  data: z.object({ id: z.string(), projectID: z.string() }),
});
const worktreeResponse = z.object({ directory: z.string() });
const rpcResponse = z.object({ output: z.unknown() });
const admittedReview = z.looseObject({
  delegateSessionID: z.string(),
  turn: z.object({ id: z.string(), status: z.literal("inProgress") }),
});
const finishedReview = z.looseObject({
  text: z.string(),
  turn: z.object({
    id: z.string(),
    status: z.enum(["interrupted", "completed", "failed"]),
  }),
});

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {string} text @returns {unknown} */
function decodeJson(text) {
  return JSON.parse(text);
}

/** @param {string} method @param {string} path @param {object} [data] */
async function request(method, path, data) {
  const server = process.env["OPENCODE_REVIEW_SERVER"] ?? "";
  const args = server === "" ? [] : ["--server", server];
  if (data !== undefined)
    args.push("api", method, path, "--data", JSON.stringify(data));
  else args.push("api", method, path);
  try {
    const { stdout } = await exec("opencode", args, {
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trim() === "" ? undefined : decodeJson(stdout);
  } catch (error) {
    let response;
    if (
      typeof error === "object" &&
      error !== null &&
      "stdout" in error &&
      typeof error.stdout === "string"
    ) {
      try {
        response = errorResponse.safeParse(decodeJson(error.stdout)).data;
      } catch (parseError) {
        if (!(parseError instanceof SyntaxError)) throw parseError;
      }
    }
    if (response !== undefined) {
      throw Object.assign(
        new Error(response.message ?? errorMessage(error), { cause: error }),
        { type: response.type },
      );
    }
    const stderr =
      typeof error === "object" &&
      error !== null &&
      "stderr" in error &&
      typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";
    throw new Error(stderr === "" ? errorMessage(error) : stderr, {
      cause: error,
    });
  }
}

/** @param {string} path @param {object} data */
const post = (path, data) => request("POST", path, data);
/** @param {string} sessionID */
const remove = (sessionID) =>
  request("DELETE", `/api/session/${encodeURIComponent(sessionID)}`);

/** @param {() => Promise<unknown>} start */
async function startReview(start) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      return admittedReview.parse(await start());
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("type" in error) ||
        error.type !== "rpc.unavailable" ||
        Date.now() >= deadline
      )
        throw error;
      await delay(200);
    }
  }
}

async function main() {
  const options = cliArguments(process.argv.slice(2), () =>
    readFileSync(0, "utf8"),
  );
  if (options.help === true) {
    console.log(`Usage: opencode-review [OPTIONS] (--uncommitted | --base BRANCH | --commit SHA | INSTRUCTIONS | -)

  --title TITLE                 Display title for a commit review
  -m, --model PROVIDER/MODEL    Select the session model, optionally with #variant
  -w, --worktree[=NAME]          Start in a managed Git worktree
  --skip-git-repo-check          Allow custom targets outside Git
  --json                        Print review events as JSON Lines
  --ephemeral                   Remove temporary sessions when the review ends
  -o, --output-last-message FILE Save the formatted review result`);
    return;
  }

  let directory = realpathSync(process.cwd());
  let root;
  if (options.skipGitRepoCheck !== true || options.worktree !== undefined) {
    root = (
      await exec("git", ["rev-parse", "--show-toplevel"], {
        cwd: directory,
      }).catch((/** @type {unknown} */ error) => {
        throw new Error(
          "Run code review inside a Git worktree, or pass --skip-git-repo-check.",
          { cause: error },
        );
      })
    ).stdout.trimEnd();
  }

  /** @type {string | undefined} */
  let sessionID;
  /** @type {z.infer<typeof admittedReview> | undefined} */
  let admitted;
  /** @param {string} method @param {object} input */
  const rpc = async (method, input) => {
    const location = `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
    return rpcResponse.parse(
      await post(`/api/rpc/review/${method}${location}`, { input }),
    ).output;
  };
  const interruptRequest = new AbortController();
  const interruptionRequested = () => interruptRequest.signal.aborted;
  /** @type {Promise<unknown> | undefined} */
  let cancellation;
  const interrupt = () => {
    interruptRequest.abort();
    if (admitted !== undefined && sessionID !== undefined) {
      cancellation ??= rpc("cancel", {
        sessionID,
        delegateSessionID: admitted.delegateSessionID,
      }).catch((/** @type {unknown} */ error) => {
        console.error(errorMessage(error));
      });
    }
  };
  process.on("SIGINT", interrupt);
  try {
    const { data: session } = sessionResponse.parse(
      await post("/api/session", {
        location: { directory },
        model: options.model,
      }),
    );
    sessionID = session.id;
    if (options.worktree !== undefined && !interruptionRequested()) {
      const worktree = worktreeResponse.parse(
        await post("/api/worktree", {
          projectID: session.projectID,
          from: root,
          name: options.worktree.name,
        }),
      );
      await remove(sessionID);
      sessionID = undefined;
      directory = worktree.directory;
      const data = sessionResponse.parse(
        await post("/api/session", {
          location: { directory },
          model: options.model,
        }),
      );
      sessionID = data.data.id;
    }
    if (interruptionRequested()) {
      process.exitCode = 130;
      return;
    }
    admitted = await startReview(() =>
      rpc("start", {
        sessionID,
        target: options.target,
        ephemeral: options.ephemeral,
      }),
    );
    if (interruptionRequested()) interrupt();
    if (options.json === true) {
      console.log(JSON.stringify({ type: "review.entered", ...admitted }));
    }
    const result = finishedReview.parse(
      await rpc("wait", { sessionID, turnID: admitted.turn.id }),
    );
    if (options.json === true)
      console.log(JSON.stringify({ type: "review.exited", ...result }));
    else console.log(result.text);
    if (result.turn.status === "interrupted") process.exitCode = 130;
    else if (result.turn.status === "failed") process.exitCode = 1;
    else if (options.output !== undefined && options.output !== "")
      writeFileSync(options.output, result.text);
  } finally {
    await cancellation;
    if (options.ephemeral === true && sessionID !== undefined)
      await remove(sessionID);
    process.off("SIGINT", interrupt);
  }
}

try {
  await main();
} catch (error) {
  console.error(errorMessage(error));
  process.exitCode = 1;
}
