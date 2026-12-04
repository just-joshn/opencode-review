#!/usr/bin/env node
import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getSystemErrorMessage, promisify } from "node:util";
import { z } from "zod";
import {
  helpText,
  parseArguments,
  targetFromText,
  targetHint,
  trimReviewText,
  usageError,
} from "./arguments.mjs";
import { decodePrompt } from "./input.mjs";
import { humanReporter, jsonReporter } from "./output.mjs";

const exec = promisify(execFile);
const errorResponse = z.object({
  message: z.string().optional(),
  type: z.string().optional(),
});
const sessionResponse = z.object({
  data: z.object({
    id: z.string(),
    model: z
      .object({
        providerID: z.string(),
        id: z.string(),
        variant: z.string().optional(),
      })
      .optional(),
  }),
});
const defaultModelResponse = z.object({
  data: z
    .object({
      id: z.string(),
      providerID: z.string(),
      variant: z.string().optional(),
    })
    .optional(),
});
const rpcResponse = z.object({ output: z.unknown() });
const admittedReview = z.looseObject({
  delegateSessionID: z.string(),
  turn: z.object({ id: z.string(), status: z.literal("inProgress") }),
});
const finishedReview = z.looseObject({
  text: z.string(),
  error: z.string().optional(),
  turn: z.object({
    id: z.string(),
    status: z.enum(["interrupted", "completed", "failed"]),
  }),
});
const progressPage = z.object({
  events: z.array(
    z.looseObject({
      seq: z.number(),
      callID: z.string(),
      tool: z.string(),
      state: z.enum(["started", "completed", "failed"]),
      input: z.record(z.string(), z.unknown()),
      output: z.string().optional(),
      error: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      startedAt: z.number(),
      endedAt: z.number().optional(),
    }),
  ),
  cursor: z.number(),
  done: z.boolean(),
});
const packageInfo = z.object({ version: z.string() });

/** Ends the process with a message that already has its final wording. */
class Terminate extends Error {
  /** @param {number} code @param {string} [text] */
  constructor(code, text) {
    super(text ?? "");
    this.code = code;
    this.text = text;
  }
}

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
 * @param {AbortSignal | undefined} signal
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
      ...(signal === undefined ? {} : { signal }),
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

/** @param {string} directory */
function insideRepository(directory) {
  for (let current = directory; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return true;
    if (dirname(current) === current) return false;
  }
}

/** @param {string} path */
function inheritedDescriptor(path) {
  if (path === "/dev/stdout") return 1;
  if (path === "/dev/stderr") return 2;
  const number = /^\/(?:dev|proc\/self)\/fd\/(\d+)$/.exec(path)?.[1];
  return number === undefined ? undefined : Number(number);
}

/**
 * @typedef {{ descriptor: number, stdout: boolean, inherited: boolean }} LastMessage
 * @param {string} path
 * @returns {LastMessage}
 */
function openLastMessage(path) {
  const inherited = inheritedDescriptor(path);
  try {
    if (inherited === undefined)
      return {
        descriptor: openSync(path, "w"),
        stdout: false,
        inherited: false,
      };
    fstatSync(inherited);
    return { descriptor: inherited, stdout: inherited === 1, inherited: true };
  } catch (error) {
    const errno =
      typeof error === "object" && error !== null && "errno" in error
        ? Number(error.errno)
        : 0;
    const reason = getSystemErrorMessage(errno);
    const detail = `${reason.charAt(0).toUpperCase()}${reason.slice(1)} (os error ${String(Math.abs(errno))})`;
    throw new Terminate(
      1,
      `Error: Failed to open last message file ${JSON.stringify(path)}: ${detail}`,
    );
  }
}

function readStdin() {
  let bytes;
  try {
    bytes = readFileSync(0);
  } catch (error) {
    throw new Terminate(
      1,
      `Failed to read prompt from stdin: ${errorMessage(error)}`,
    );
  }
  const decoded = decodePrompt(bytes);
  if ("error" in decoded) {
    throw new Terminate(
      1,
      `Failed to read prompt from stdin: ${decoded.error}`,
    );
  }
  if (trimReviewText(decoded.text) === "")
    throw new Terminate(1, "No prompt provided via stdin.");
  return decoded.text;
}

/** @param {import("./arguments.mjs").Options} options @returns {import("./schema.js").ReviewTarget} */
function resolveTarget(options) {
  if (options.uncommitted) return { type: "uncommittedChanges" };
  if (options.base !== undefined)
    return { type: "baseBranch", branch: options.base };
  if (options.commit !== undefined) {
    return {
      type: "commit",
      sha: options.commit,
      ...(options.title === undefined ? {} : { title: options.title }),
    };
  }
  if (options.prompt === undefined) {
    throw new Terminate(
      1,
      "Error: Specify --uncommitted, --base, --commit, or provide custom review instructions",
    );
  }
  try {
    return targetFromText(
      options.prompt === "-" ? readStdin() : options.prompt,
    );
  } catch (error) {
    if (error instanceof Terminate) throw error;
    throw new Terminate(1, "Error: Review prompt cannot be empty");
  }
}

/** @param {string | undefined} text */
function modelOption(text) {
  if (text === undefined) return undefined;
  const [, providerID, id, variant] =
    /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(text) ?? [];
  if (providerID === undefined || id === undefined) {
    throw new Terminate(
      1,
      "Error: --model must use provider/model or provider/model#variant",
    );
  }
  return { providerID, id, ...(variant === undefined ? {} : { variant }) };
}

/** @param {string} directory */
const location = (directory) =>
  `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;

/** @param {string} text */
const toStdout = (text) => {
  process.stdout.write(text);
};
/** @param {string} text */
const toStderr = (text) => {
  process.stderr.write(text);
};

/**
 * @param {import("./arguments.mjs").Options} options
 * @param {import("./schema.js").ReviewTarget} target
 * @param {LastMessage | undefined} lastMessage
 */
async function review(options, target, lastMessage) {
  const directory = realpathSync(process.cwd());
  const model = modelOption(options.model);
  const manifest = [
    new URL("../package.json", import.meta.url),
    new URL("../../package.json", import.meta.url),
  ].find((candidate) => existsSync(candidate));
  const { version } = packageInfo.parse(
    decodeJson(readFileSync(manifest ?? "package.json", "utf8")),
  );
  const color =
    options.color === "always" ||
    (options.color === "auto" && process.stderr.isTTY);
  const reporter = options.json
    ? jsonReporter(toStdout)
    : humanReporter({
        write: toStderr,
        color,
        version,
        directory,
        stdoutTerminal: process.stdout.isTTY,
        stderrTerminal: process.stderr.isTTY,
      });

  const before = new AbortController();
  let interrupts = 0;
  /** @type {(() => Promise<unknown>) | undefined} */
  let cancel;
  const onInterrupt = () => {
    interrupts += 1;
    if (interrupts > 1) process.exit(130);
    if (cancel === undefined) before.abort();
    else void cancel().catch(() => undefined);
  };
  process.on("SIGINT", onInterrupt);

  /** @type {string | undefined} */
  let sessionID;
  try {
    /** @param {string} method @param {object} input @param {AbortSignal} [signal] */
    const rpc = async (method, input, signal) =>
      rpcResponse.parse(
        await request(
          "POST",
          `/api/rpc/review/${method}${location(directory)}`,
          signal,
          { input },
        ),
      ).output;
    const session = sessionResponse.parse(
      await request("POST", "/api/session", before.signal, {
        location: { directory },
        ...(model === undefined ? {} : { model }),
      }),
    ).data;
    sessionID = session.id;
    const parent = session.id;
    const effective =
      session.model ??
      (await request(
        "GET",
        `/api/model/default${location(directory)}`,
        before.signal,
      )
        .then((response) => defaultModelResponse.parse(response).data)
        .catch(() => undefined));
    reporter.start({
      sessionID: parent,
      model: effective?.id ?? "default",
      provider: effective?.providerID ?? "default",
      effort:
        effective?.variant === undefined || effective.variant === "default"
          ? "none"
          : effective.variant,
      hint: targetHint(target),
    });
    before.signal.throwIfAborted();
    const admitted = await startReview(
      () =>
        rpc("start", {
          sessionID: parent,
          target,
          ...(options.ephemeral ? { ephemeral: true } : {}),
        }),
      before.signal,
    );
    cancel = () =>
      rpc("cancel", {
        sessionID: parent,
        delegateSessionID: admitted.delegateSessionID,
      });
    if (interrupts > 0) void cancel().catch(() => undefined);
    reporter.turnStarted();

    let after = 0;
    for (;;) {
      const page = progressPage.parse(
        await rpc("progress", {
          sessionID: parent,
          turnID: admitted.turn.id,
          after,
        }),
      );
      for (const item of page.events) reporter.item(item);
      after = page.cursor;
      if (page.done) break;
    }
    const report = finishedReview.parse(
      await rpc("wait", { sessionID: parent, turnID: admitted.turn.id }),
    );
    const outcome = {
      status: report.turn.status,
      text: report.text,
      error: report.error,
    };
    const printed = reporter.finish(outcome);
    if (printed !== undefined) toStdout(`${printed}\n`);
    if (
      lastMessage !== undefined &&
      outcome.status === "completed" &&
      !(printed !== undefined && lastMessage.stdout)
    )
      writeSync(lastMessage.descriptor, outcome.text);
    if (outcome.status !== "completed") process.exitCode = 1;
  } catch (error) {
    if (!before.signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    process.off("SIGINT", onInterrupt);
    if (options.ephemeral && sessionID !== undefined) {
      await request(
        "DELETE",
        `/api/session/${encodeURIComponent(sessionID)}`,
        undefined,
      ).catch((/** @type {unknown} */ error) => {
        if (!before.signal.aborted) throw error;
      });
    }
  }
}

async function main() {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.kind === "help") {
    toStdout(helpText);
    return;
  }
  if (parsed.kind === "error") {
    toStderr(usageError(parsed));
    process.exitCode = 2;
    return;
  }
  const { options } = parsed;
  if (options.worktree)
    throw new Terminate(
      1,
      "Error: `--worktree` is not supported for code review",
    );
  const target = resolveTarget(options);
  if (
    !options.skipGitRepoCheck &&
    !insideRepository(realpathSync(process.cwd()))
  ) {
    throw new Terminate(
      1,
      "Not inside a trusted directory and --skip-git-repo-check was not specified.",
    );
  }
  const lastMessage =
    options.output === undefined ? undefined : openLastMessage(options.output);
  try {
    await review(options, target, lastMessage);
  } finally {
    if (lastMessage !== undefined && !lastMessage.inherited)
      closeSync(lastMessage.descriptor);
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Terminate) {
    if (error.text !== undefined) toStderr(`${error.text}\n`);
    process.exitCode = error.code;
  } else {
    toStderr(`Error: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
