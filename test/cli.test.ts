import { deepEqual, equal, match } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const interrupted =
  "Review was interrupted. Please re-run /review and wait for it to complete.";

const server = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const state = process.env.FAKE_STATE;
const mode = process.env.FAKE_MODE;
const args = process.argv.slice(2);
const method = args[args.indexOf("api") + 1];
const path = args[args.indexOf("api") + 2];
appendFileSync(join(state, "calls"), path + "\\n");
appendFileSync(join(state, "requests"), JSON.stringify({
  method,
  path,
  data: args.includes("--data") ? JSON.parse(args[args.indexOf("--data") + 1]) : undefined,
  server: args.includes("--server") ? args[args.indexOf("--server") + 1] : undefined,
}) + "\\n");
const count = (name) => {
  appendFileSync(join(state, name), "x");
  return readFileSync(join(state, name), "utf8").length;
};
const hang = () => {
  setTimeout(() => process.exit(1), 10_000);
  return new Promise(() => undefined);
};
const reply = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const run = {
  sessionID: "ses_parent",
  delegateSessionID: "ses_review",
  turn: { id: "msg_turn", status: "inProgress" },
};
const exited = (status, text) => ({
  output: { ...run, text, turn: { id: "msg_turn", status } },
});
if (args.includes("DELETE")) {
  if (mode === "delete-fails") {
    process.stderr.write("cannot delete\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (path === "/api/session") {
  if (mode === "hang-session") await hang();
  if (mode === "garbage") process.stdout.write("not json\\n");
  else if (mode === "bad-session") reply({ data: {} });
  else reply({ data: { id: mode === "worktree" && count("sessions") > 1 ? "ses_worktree" : "ses_parent", projectID: "prj" } });
} else if (path === "/api/worktree") {
  reply({ directory: "/fake/worktree" });
} else if (path.startsWith("/api/rpc/review/start")) {
  if (mode === "unavailable" && count("starts") <= 2) {
    process.stdout.write(JSON.stringify({ type: "rpc.unavailable", message: "Review is starting" }) + "\\n");
    process.exit(1);
  }
  if (mode === "rejected") {
    process.stdout.write(JSON.stringify({ type: "invalid_request", message: "Wait for the current turn to finish" }) + "\\n");
    process.exit(1);
  }
  if (mode === "stderr") {
    process.stderr.write("boom\\n");
    process.exit(1);
  }
  reply({ output: run });
} else if (path.startsWith("/api/rpc/review/cancel")) {
  if (mode === "hang-cancel") await hang();
  writeFileSync(join(state, "cancelled"), "");
  reply({ output: { interrupted: true } });
} else if (path.startsWith("/api/rpc/review/wait")) {
  if (mode === "failed") reply(exited("failed", "Review failed text."));
  else if (mode === "interrupted") reply(exited("interrupted", "Review stopped."));
  else if (mode === "ok" || mode === "unavailable" || mode === "worktree" || mode === "delete-fails") reply(exited("completed", "Review passed."));
  else if (existsSync(join(state, "cancelled"))) reply(exited("interrupted", ${JSON.stringify(interrupted)}));
  else await hang();
}
`;

const request = z.object({
  method: z.string(),
  path: z.string(),
  data: z.unknown().optional(),
  server: z.string().optional(),
});
type Request = z.infer<typeof request>;

interface Outcome {
  code: number | null;
  stdout: string;
  stderr: string;
  saved: string | undefined;
  calls: string;
  requests: Request[];
  directory: string;
}

interface Options {
  git?: boolean;
  skipGitCheck?: boolean;
  stdin?: string;
  prompt?: string[];
  env?: Record<string, string>;
}

async function review(
  mode: string,
  args: string[],
  interrupts: readonly string[] = [],
  options: Options = {},
): Promise<Outcome> {
  const directory = mkdtempSync(join(tmpdir(), "opencode-review-cli-"));
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(directory, "server.mjs"), server);
  writeFileSync(
    join(bin, "opencode"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(directory, "server.mjs")}" "$@"\n`,
    { mode: 0o755 },
  );
  const calls = join(directory, "calls");
  writeFileSync(calls, "");
  writeFileSync(join(directory, "requests"), "");
  const work = join(directory, "work");
  mkdirSync(work);
  if (options.git === true) execFileSync("git", ["init", "-q", work]);
  const skip = options.skipGitCheck === false ? [] : ["--skip-git-repo-check"];
  const child = spawn(
    process.execPath,
    [cli, ...skip, ...args, ...(options.prompt ?? ["Check output"])],
    {
      cwd: work,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        FAKE_MODE: mode,
        FAKE_STATE: directory,
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin.end(options.stdin ?? "");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exit = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => {
      resolve(code);
    });
  });
  try {
    for (const call of interrupts) {
      const deadline = Date.now() + 5_000;
      while (!readFileSync(calls, "utf8").includes(call)) {
        if (Date.now() > deadline) throw new Error(`No ${call} request`);
        await delay(20);
      }
      child.kill("SIGINT");
    }
    const code = await Promise.race([
      exit,
      delay(5_000).then(() => {
        throw new Error("The review did not exit after the interrupt");
      }),
    ]);
    const output = join(work, "result.txt");
    return {
      code,
      stdout,
      stderr,
      saved: existsSync(output) ? readFileSync(output, "utf8") : undefined,
      calls: readFileSync(calls, "utf8"),
      requests: readFileSync(join(directory, "requests"), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => request.parse(JSON.parse(line))),
      directory: realpathSync(work),
    };
  } finally {
    child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
}

await test("Ctrl+C stops a review whose session request never answers", async () => {
  const outcome = await review("hang-session", [], ["/api/session"]);
  equal(outcome.code, 130);
  equal(outcome.calls.includes("/api/rpc/review/start"), false);
});

await test("Ctrl+C cancels a running review and reports the interruption", async () => {
  const outcome = await review("hang-wait", [], ["/api/rpc/review/wait"]);
  equal(outcome.code, 130);
  match(outcome.calls, /\/api\/rpc\/review\/cancel/);
  equal(outcome.stdout, `${interrupted}\n`);
});

await test("a second Ctrl+C stops a review whose cancellation never answers", async () => {
  const outcome = await review(
    "hang-cancel",
    [],
    ["/api/rpc/review/wait", "/api/rpc/review/cancel"],
  );
  equal(outcome.code, 130);
});

await test("the last message file keeps the result of a failed review", async () => {
  const outcome = await review("failed", ["-o", "result.txt"]);
  equal(outcome.code, 1);
  equal(outcome.saved, "Review failed text.");
});

const location = (directory: string) => ({
  location: encodeURIComponent(directory),
});
const rpc = (method: string, directory: string) =>
  `/api/rpc/review/${method}?location%5Bdirectory%5D=${location(directory).location}`;

await test("--help prints the usage without contacting OpenCode", async () => {
  const outcome = await review("ok", ["--help"], [], { prompt: [] });
  equal(outcome.code, 0);
  match(outcome.stdout, /^Usage: opencode-review/);
  match(outcome.stdout, /--worktree/);
  deepEqual(outcome.requests, []);
});

await test("a review outside a Git worktree is refused unless the check is skipped", async () => {
  const outcome = await review("ok", [], [], { skipGitCheck: false });
  equal(outcome.code, 1);
  match(
    outcome.stderr,
    /Run code review inside a Git worktree, or pass --skip-git-repo-check\./,
  );
  deepEqual(outcome.requests, []);
});

await test("a completed review prints its text, saves it and sends the chosen model", async () => {
  const outcome = await review(
    "ok",
    ["-o", "result.txt", "--model", "fixture/reviewer#high"],
    [],
    { git: true, skipGitCheck: false },
  );
  equal(outcome.code, 0);
  equal(outcome.stdout, "Review passed.\n");
  equal(outcome.saved, "Review passed.");
  deepEqual(
    outcome.requests.map(({ method, path, data }) => ({ method, path, data })),
    [
      {
        method: "POST",
        path: "/api/session",
        data: {
          location: { directory: outcome.directory },
          model: { providerID: "fixture", id: "reviewer", variant: "high" },
        },
      },
      {
        method: "POST",
        path: rpc("start", outcome.directory),
        data: {
          input: {
            sessionID: "ses_parent",
            target: { type: "custom", instructions: "Check output" },
          },
        },
      },
      {
        method: "POST",
        path: rpc("wait", outcome.directory),
        data: { input: { sessionID: "ses_parent", turnID: "msg_turn" } },
      },
    ],
  );
});

await test("review instructions can be read from standard input", async () => {
  const outcome = await review("ok", [], [], {
    prompt: ["-"],
    stdin: "  Review from stdin \n",
  });
  equal(outcome.code, 0);
  const start = outcome.requests.find((entry) => entry.path.includes("/start"));
  deepEqual(start?.data, {
    input: {
      sessionID: "ses_parent",
      target: { type: "custom", instructions: "Review from stdin" },
    },
  });
});

await test("--json prints the review events and --ephemeral removes the session", async () => {
  const outcome = await review("ok", ["--json", "--ephemeral"]);
  equal(outcome.code, 0);
  const [entered, exited, ...rest] = outcome.stdout.trim().split("\n");
  deepEqual(rest, []);
  deepEqual(JSON.parse(entered ?? ""), {
    type: "review.entered",
    sessionID: "ses_parent",
    delegateSessionID: "ses_review",
    turn: { id: "msg_turn", status: "inProgress" },
  });
  deepEqual(JSON.parse(exited ?? ""), {
    type: "review.exited",
    sessionID: "ses_parent",
    delegateSessionID: "ses_review",
    text: "Review passed.",
    turn: { id: "msg_turn", status: "completed" },
  });
  const start = outcome.requests.find((entry) => entry.path.includes("/start"));
  deepEqual(start?.data, {
    input: {
      sessionID: "ses_parent",
      target: { type: "custom", instructions: "Check output" },
      ephemeral: true,
    },
  });
  const last = outcome.requests.at(-1);
  deepEqual(
    { method: last?.method, path: last?.path },
    { method: "DELETE", path: "/api/session/ses_parent" },
  );
});

await test("OPENCODE_REVIEW_SERVER selects the OpenCode server", async () => {
  const outcome = await review("ok", [], [], {
    env: { OPENCODE_REVIEW_SERVER: "http://127.0.0.1:4096" },
  });
  equal(outcome.code, 0);
  equal(outcome.requests.length > 0, true);
  for (const entry of outcome.requests)
    equal(entry.server, "http://127.0.0.1:4096");
});

await test("--worktree moves the review into a new worktree session", async () => {
  const outcome = await review("worktree", ["--worktree=topic"], [], {
    git: true,
    skipGitCheck: false,
  });
  equal(outcome.code, 0);
  equal(outcome.stdout, "Review passed.\n");
  deepEqual(
    outcome.requests.map(({ method, path }) => `${method} ${path}`),
    [
      "POST /api/session",
      "POST /api/worktree",
      "DELETE /api/session/ses_parent",
      "POST /api/session",
      `POST ${rpc("start", "/fake/worktree")}`,
      `POST ${rpc("wait", "/fake/worktree")}`,
    ],
  );
  deepEqual(outcome.requests[1]?.data, {
    projectID: "prj",
    from: outcome.directory,
    name: "topic",
  });
  deepEqual(outcome.requests[3]?.data, {
    location: { directory: "/fake/worktree" },
  });
  deepEqual(outcome.requests[4]?.data, {
    input: {
      sessionID: "ses_worktree",
      target: { type: "custom", instructions: "Check output" },
    },
  });
});

await test("a review that is still starting is retried until OpenCode accepts it", async () => {
  const outcome = await review("unavailable", []);
  equal(outcome.code, 0);
  equal(outcome.stdout, "Review passed.\n");
  equal(
    outcome.calls.split("\n").filter((call) => call.includes("/start")).length,
    3,
  );
});

await test("an interrupted review exits with the interrupt status", async () => {
  const outcome = await review("interrupted", []);
  equal(outcome.code, 130);
  equal(outcome.stdout, "Review stopped.\n");
});

await test("errors from OpenCode reach the user and fail the command", async () => {
  const rejected = await review("rejected", []);
  equal(rejected.code, 1);
  match(rejected.stderr, /Wait for the current turn to finish/);
  equal(rejected.calls.includes("/wait"), false);

  const stderr = await review("stderr", []);
  equal(stderr.code, 1);
  match(stderr.stderr, /boom/);

  const garbage = await review("garbage", []);
  equal(garbage.code, 1);
  match(garbage.stderr, /JSON/);

  const malformed = await review("bad-session", []);
  equal(malformed.code, 1);
  equal(malformed.stderr.length > 0, true);
  equal(malformed.calls.includes("/start"), false);
});

await test("invalid options are rejected before any request", async () => {
  const outcome = await review("ok", ["--model", "reviewer"]);
  equal(outcome.code, 1);
  match(outcome.stderr, /--model must use provider\/model/);
  deepEqual(outcome.requests, []);
});

await test("a session that cannot be removed after an ephemeral review fails the command", async () => {
  const outcome = await review("delete-fails", ["--ephemeral"]);
  equal(outcome.code, 1);
  match(outcome.stderr, /cannot delete/);
});
