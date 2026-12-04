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

/**
 * @param {string} method
 * @param {string} path
 * @param {AbortSignal} signal
 * @param {object} [data]
 */
async function request(method, path, signal, data) {
  const server = process.env["OPENCODE_REVIEW_SERVER"] ?? "";
  const args = server === "" ? [] : ["--server", server];
  args.push("api", method, path);
  if (data !== undefined) args.push("--data", JSON.stringify(data));
  try {
    const { stdout } = await exec("opencode", args, {
      maxBuffer: 4 * 1024 * 1024,
      signal,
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

/** @param {string} path @param {object} data @param {AbortSignal} signal */
const post = (path, data, signal) => request("POST", path, signal, data);
/** @param {string} sessionID @param {AbortSignal} signal */
const remove = (sessionID, signal) =>
  request("DELETE", `/api/session/${encodeURIComponent(sessionID)}`, signal);

/** @param {() => Promise<unknown>} start @param {AbortSignal} signal */
async function startReview(start, signal) {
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
      await delay(200, undefined, { signal });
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
  /** @param {AbortSignal} signal */
  const createSession = async (signal) => {
    const response = await post(
      "/api/session",
      { location: { directory }, model: options.model },
      signal,
    );
    return sessionResponse.parse(response).data;
  };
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

  /** @param {string} method @param {object} input @param {AbortSignal} signal */
  const rpc = async (method, input, signal) => {
    const location = `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
    return rpcResponse.parse(
      await post(`/api/rpc/review/${method}${location}`, { input }, signal),
    ).output;
  };
  const stop = new AbortController();
  const force = new AbortController();
  const interrupt = () => {
    if (stop.signal.aborted) force.abort();
    stop.abort();
  };
  process.on("SIGINT", interrupt);
  /** @type {string | undefined} */
  let sessionID;
  /** @type {z.infer<typeof admittedReview> | undefined} */
  let admitted;
  /** @type {z.infer<typeof finishedReview> | undefined} */
  let result;
  try {
    try {
      const session = await createSession(stop.signal);
      sessionID = session.id;
      if (options.worktree !== undefined) {
        const worktree = worktreeResponse.parse(
          await post(
            "/api/worktree",
            {
              projectID: session.projectID,
              from: root,
              name: options.worktree.name,
            },
            stop.signal,
          ),
        );
        await remove(sessionID, force.signal);
        sessionID = undefined;
        directory = worktree.directory;
        sessionID = (await createSession(stop.signal)).id;
      }
      stop.signal.throwIfAborted();
      const parent = sessionID;
      admitted = await startReview(
        () =>
          rpc(
            "start",
            {
              sessionID: parent,
              target: options.target,
              ephemeral: options.ephemeral,
            },
            force.signal,
          ),
        force.signal,
      );
      if (options.json === true) {
        console.log(JSON.stringify({ type: "review.entered", ...admitted }));
      }
      result = finishedReview.parse(
        await rpc("wait", { sessionID, turnID: admitted.turn.id }, stop.signal),
      );
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
    if (result === undefined && admitted !== undefined) {
      const run = { sessionID, delegateSessionID: admitted.delegateSessionID };
      await rpc("cancel", run, force.signal);
      result = finishedReview.parse(
        await rpc(
          "wait",
          { sessionID, turnID: admitted.turn.id },
          force.signal,
        ),
      );
    }
    if (result === undefined) {
      process.exitCode = 130;
      return;
    }
    if (options.json === true)
      console.log(JSON.stringify({ type: "review.exited", ...result }));
    else console.log(result.text);
    if (options.output !== undefined && options.output !== "")
      writeFileSync(options.output, result.text);
    if (result.turn.status === "interrupted") process.exitCode = 130;
    else if (result.turn.status === "failed") process.exitCode = 1;
  } catch (error) {
    if (!force.signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    if (options.ephemeral === true && sessionID !== undefined) {
      await remove(sessionID, force.signal).catch(
        (/** @type {unknown} */ error) => {
          if (!force.signal.aborted) throw error;
        },
      );
    }
    process.off("SIGINT", interrupt);
  }
}

try {
  await main();
} catch (error) {
  console.error(errorMessage(error));
  process.exitCode = 1;
}
