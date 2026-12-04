import { deepEqual, equal, match, ok } from "node:assert/strict";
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
import { helpText } from "../src/arguments.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const version = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync("package.json", "utf8"))).version;
const interrupted =
  "Review was interrupted. Please re-run /review and wait for it to complete.";
const fixtureText =
  "Fixture explanation.\n\nReview comment:\n\n- [P1] Fixture finding — /repo/a.txt:1-1\n  Detail.";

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
const text = ${JSON.stringify(fixtureText)};
const exited = (status, body, error) => ({
  output: { ...run, text: body, ...(error ? { error } : {}), turn: { id: "msg_turn", status } },
});
const tools = [
  { seq: 1, callID: "c1", tool: "shell", state: "started", input: { command: "git status --short" }, startedAt: 100 },
  { seq: 2, callID: "c1", tool: "shell", state: "completed", input: { command: "git status --short" }, output: " M a.txt\\n", metadata: { exit: 0 }, startedAt: 100, endedAt: 103 },
  { seq: 3, callID: "c2", tool: "shell", state: "completed", input: { command: "false", workdir: "/elsewhere" }, output: "", metadata: { exit: 3 }, startedAt: 110, endedAt: 111 },
  { seq: 4, callID: "c3", tool: "edit", state: "started", input: { filePath: "/repo/a.txt" }, startedAt: 120 },
  { seq: 5, callID: "c3", tool: "edit", state: "completed", input: { filePath: "/repo/a.txt" }, metadata: { files: [{ file: "/repo/a.txt" }] }, startedAt: 120, endedAt: 121 },
  { seq: 6, callID: "c4", tool: "fixture_lookup", state: "started", input: {}, startedAt: 130 },
  { seq: 7, callID: "c4", tool: "fixture_lookup", state: "failed", input: {}, error: "lookup failed", startedAt: 130, endedAt: 131 },
  { seq: 8, callID: "c5", tool: "grep", state: "completed", input: { pattern: "x" }, output: "a.txt:1", startedAt: 140, endedAt: 141 },
];
if (args.includes("DELETE")) {
  if (mode === "delete-fails") {
    process.stderr.write("cannot delete\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (path.startsWith("/api/model/default")) {
  if (mode === "no-default") process.exit(1);
  reply({ data: { id: "fallback", providerID: "acme" } });
} else if (path === "/api/session") {
  if (mode === "hang-session") await hang();
  if (mode === "garbage") process.stdout.write("not json\\n");
  else if (mode === "bad-session") reply({ data: {} });
  else if (mode === "no-model" || mode === "no-default") reply({ data: { id: "ses_parent" } });
  else reply({ data: { id: "ses_parent", model: process.env.FAKE_MODEL ? JSON.parse(process.env.FAKE_MODEL) : { providerID: "fixture", id: "parent", variant: "high" } } });
} else if (path.startsWith("/api/rpc/review/start")) {
  if (mode === "unavailable" && count("starts") <= 2) {
    process.stdout.write(JSON.stringify({ type: "rpc.unavailable", message: "Review is starting" }) + "\\n");
    process.exit(1);
  }
  if (mode === "hang-start") await hang();
  if (mode === "slow-start") await new Promise((resolve) => setTimeout(resolve, 600));
  if (mode === "rejected") {
    process.stdout.write(JSON.stringify({ type: "invalid_request", message: "branch must not be empty" }) + "\\n");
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
} else if (path.startsWith("/api/rpc/review/progress")) {
  if (mode === "hang-progress" || mode === "hang-cancel") {
    while (!existsSync(join(state, "cancelled"))) {
      if (mode === "hang-cancel") await hang();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    reply({ output: { events: [], cursor: 0, done: true } });
  } else if (mode === "paged" && count("pages") === 1) {
    reply({ output: { events: tools.slice(0, 2), cursor: 2, done: false } });
  } else if (mode === "paged") {
    reply({ output: { events: tools.slice(2), cursor: 8, done: true } });
  } else if (mode === "quiet") {
    reply({ output: { events: [], cursor: 0, done: true } });
  } else {
    reply({ output: { events: tools, cursor: 8, done: true } });
  }
} else if (path.startsWith("/api/rpc/review/wait")) {
  if (mode === "failed") reply(exited("failed", ${JSON.stringify(interrupted)}, "Provider exploded"));
  else if (mode === "interrupted") reply(exited("interrupted", ${JSON.stringify(interrupted)}));
  else if (mode === "empty") reply(exited("completed", ${JSON.stringify(interrupted)}));
  else if (existsSync(join(state, "cancelled"))) reply(exited("interrupted", ${JSON.stringify(interrupted)}));
  else reply(exited("completed", text));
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
  stdin?: Uint8Array | string;
  env?: Record<string, string>;
  cwd?: string;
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
  mkdirSync(join(work, "nested"), { recursive: true });
  if (options.git === true) execFileSync("git", ["init", "-q", work]);
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: join(work, options.cwd ?? ""),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      FAKE_MODE: mode,
      FAKE_STATE: directory,
      ...options.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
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
      await delay(200);
    }
    const code = await Promise.race([
      exit,
      delay(8_000).then(() => {
        throw new Error("The review did not exit");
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

const eventLine = z.record(z.string(), z.unknown());
const events = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => eventLine.parse(JSON.parse(line)));
const skip = "--skip-git-repo-check";
const location = (directory: string) =>
  `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
const rpc = (method: string, directory: string) =>
  `/api/rpc/review/${method}${location(directory)}`;
const header = (directory: string, hint: string) =>
  `OpenCode Review v${version}\n--------\nworkdir: ${directory}\nmodel: parent\nprovider: fixture\nreasoning effort: high\nsession id: ses_parent\n--------\nuser\n${hint}\n`;
const blocks = (directory: string) =>
  `exec\ngit status --short in ${directory}\n succeeded in 3ms:\n M a.txt\n\nexec\nfalse in /elsewhere\n exited 3 in 1ms:\napply patch\npatch: completed\n/repo/a.txt\nmcp: fixture_lookup started\nmcp: fixture_lookup (failed)\nlookup failed\nmcp: grep started\nmcp: grep (completed)\n`;

await test("--help prints the usage without contacting OpenCode", async () => {
  const outcome = await review("ok", ["--help"]);
  equal(outcome.code, 0);
  equal(outcome.stdout, helpText);
  equal(outcome.stderr, "");
  deepEqual(outcome.requests, []);
});

await test("argument errors use the usage style and exit with 2", async () => {
  const outcome = await review("ok", ["a", "b"]);
  equal(outcome.code, 2);
  equal(
    outcome.stderr,
    "error: unexpected argument 'b' found\n\nUsage: opencode-review [OPTIONS] [PROMPT]\n\nFor more information, try '--help'.\n",
  );
  equal(outcome.stdout, "");
  deepEqual(outcome.requests, []);
});

await test("runtime errors carry the Error prefix and exit with 1", async () => {
  const none = await review("ok", [skip]);
  equal(none.code, 1);
  equal(
    none.stderr,
    "Error: Specify --uncommitted, --base, --commit, or provide custom review instructions\n",
  );
  const blank = await review("ok", [skip, " "]);
  equal(blank.code, 1);
  equal(blank.stderr, "Error: Review prompt cannot be empty\n");
  const worktree = await review("ok", ["--worktree", "--uncommitted", skip]);
  equal(worktree.code, 1);
  equal(
    worktree.stderr,
    "Error: `--worktree` is not supported for code review\n",
  );
  const named = await review("ok", ["-w=topic", "--uncommitted", skip]);
  equal(named.stderr, worktree.stderr);
  const model = await review("ok", [skip, "--uncommitted", "-m", "reviewer"]);
  equal(model.code, 1);
  match(model.stderr, /^Error: --model must use provider\/model/);
  for (const outcome of [none, blank, worktree, named, model])
    deepEqual(outcome.requests, []);
});

await test("a prompt of a dash reads standard input and rejects what cannot be decoded", async () => {
  const ok = await review("ok", [skip, "-"], [], {
    stdin: Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("  Review from stdin \n"),
    ]),
  });
  equal(ok.code, 0);
  const start = ok.requests.find((entry) => entry.path.includes("/start"));
  deepEqual(start?.data, {
    input: {
      sessionID: "ses_parent",
      target: { type: "custom", instructions: "Review from stdin" },
    },
  });
  const wide = await review("ok", [skip, "-"], [], {
    stdin: Buffer.from("﻿Check wide", "utf16le"),
  });
  deepEqual(
    wide.requests.find((entry) => entry.path.includes("/start"))?.data,
    {
      input: {
        sessionID: "ses_parent",
        target: { type: "custom", instructions: "Check wide" },
      },
    },
  );
  const blank = await review("ok", [skip, "-"], [], { stdin: " \n" });
  equal(blank.code, 1);
  equal(blank.stderr, "No prompt provided via stdin.\n");
  const broken = await review("ok", [skip, "-"], [], {
    stdin: Uint8Array.from([0x68, 0xff]),
  });
  equal(broken.code, 1);
  match(
    broken.stderr,
    /^Failed to read prompt from stdin: input is not valid UTF-8 \(invalid byte at offset 1\)\. /,
  );
  const wideBroken = await review("ok", [skip, "-"], [], {
    stdin: Uint8Array.from([0xff, 0xfe, 0x00, 0x00, 0x00, 0x00]),
  });
  match(
    wideBroken.stderr,
    /^Failed to read prompt from stdin: input appears to be UTF-32LE\./,
  );
  for (const outcome of [blank, broken, wideBroken])
    deepEqual(outcome.requests, []);
});

await test("a repository is found by walking up for a .git entry, without running git", async () => {
  const outside = await review("ok", ["--uncommitted"]);
  equal(outside.code, 1);
  equal(
    outside.stderr,
    "Not inside a trusted directory and --skip-git-repo-check was not specified.\n",
  );
  deepEqual(outside.requests, []);
  const nested = await review("ok", ["--uncommitted"], [], {
    git: true,
    cwd: "nested",
  });
  equal(nested.code, 0);
  const custom = await review("ok", ["Check it"]);
  equal(custom.code, 1);
  equal(custom.stderr, outside.stderr);
  const skipped = await review("ok", [skip, "--base", "main"]);
  equal(skipped.code, 0);
});

await test("a completed review prints its blocks on stderr and its text on stdout", async () => {
  const outcome = await review(
    "ok",
    [skip, "--uncommitted", "-o", "result.txt"],
    [],
    { cwd: "" },
  );
  equal(outcome.code, 0);
  equal(outcome.stdout, `${fixtureText}\n`);
  equal(
    outcome.stderr,
    `${header(outcome.directory, "current changes")}${blocks(outcome.directory)}opencode\n${fixtureText}\n`,
  );
  equal(outcome.stderr.includes("tokens used"), false);
  equal(outcome.saved, fixtureText);
  deepEqual(
    outcome.requests.map(({ method, path }) => `${method} ${path}`),
    [
      "POST /api/session",
      `POST ${rpc("start", outcome.directory)}`,
      `POST ${rpc("progress", outcome.directory)}`,
      `POST ${rpc("wait", outcome.directory)}`,
    ],
  );
  deepEqual(outcome.requests[1]?.data, {
    input: { sessionID: "ses_parent", target: { type: "uncommittedChanges" } },
  });
  deepEqual(outcome.requests[2]?.data, {
    input: { sessionID: "ses_parent", turnID: "msg_turn", after: 0 },
  });
});

await test("progress is followed page by page from the cursor", async () => {
  const outcome = await review("paged", [skip, "--uncommitted"]);
  equal(outcome.code, 0);
  const polls = outcome.requests.filter((entry) =>
    entry.path.includes("/progress"),
  );
  deepEqual(
    polls.map((entry) => entry.data),
    [
      { input: { sessionID: "ses_parent", turnID: "msg_turn", after: 0 } },
      { input: { sessionID: "ses_parent", turnID: "msg_turn", after: 2 } },
    ],
  );
  match(outcome.stderr, /exec\ngit status --short in .*\n succeeded in 3ms:/);
  match(outcome.stderr, /mcp: grep \(completed\)/);
});

await test("the header names the model, the provider and the variant of the session", async () => {
  const plain = await review("ok", [skip, "--uncommitted"], [], {
    env: {
      FAKE_MODEL: JSON.stringify({ providerID: "acme", id: "m1" }),
    },
  });
  match(plain.stderr, /model: m1\nprovider: acme\nreasoning effort: none\n/);
  const fallback = await review("no-model", [skip, "--uncommitted"]);
  match(
    fallback.stderr,
    /model: fallback\nprovider: acme\nreasoning effort: none\n/,
  );
  const unknown = await review("no-default", [skip, "--uncommitted"]);
  equal(unknown.code, 0);
  match(
    unknown.stderr,
    /model: default\nprovider: default\nreasoning effort: none\n/,
  );
  const chosen = await review("ok", [
    skip,
    "-m",
    "fixture/reviewer#high",
    "--uncommitted",
  ]);
  deepEqual(chosen.requests[0]?.data, {
    location: { directory: chosen.directory },
    model: { providerID: "fixture", id: "reviewer", variant: "high" },
  });
  const defaulted = await review("ok", [skip, "--uncommitted"], [], {
    env: {
      FAKE_MODEL: JSON.stringify({
        providerID: "acme",
        id: "m1",
        variant: "default",
      }),
    },
  });
  match(defaulted.stderr, /reasoning effort: none\n/);
});

await test("a final message is printed once when stdout is the last message file", async () => {
  const outcome = await review("ok", [
    skip,
    "--uncommitted",
    "-o",
    "/dev/stdout",
  ]);
  equal(outcome.code, 0);
  equal(outcome.stdout, `${fixtureText}\n`);
});

await test("inherited descriptors receive the final message without being reopened", async () => {
  const stderr = await review("ok", [
    skip,
    "--uncommitted",
    "-o",
    "/dev/stderr",
  ]);
  equal(stderr.code, 0);
  equal(stderr.stdout, `${fixtureText}\n`);
  ok(stderr.stderr.endsWith(`opencode\n${fixtureText}\n${fixtureText}`));
  const closed = await review("ok", [
    skip,
    "--uncommitted",
    "-o",
    "/dev/fd/97",
  ]);
  equal(closed.code, 1);
  equal(
    closed.stderr,
    'Error: Failed to open last message file "/dev/fd/97": Bad file descriptor (os error 9)\n',
  );
  equal(closed.calls, "");
});

await test("--json prints exactly the event stream and --ephemeral removes the session", async () => {
  const outcome = await review("ok", [
    skip,
    "--json",
    "--ephemeral",
    "-o",
    "result.txt",
    "--uncommitted",
  ]);
  equal(outcome.code, 0);
  equal(outcome.stderr, "");
  const lines = events(outcome.stdout);
  deepEqual(lines, [
    { type: "thread.started", thread_id: "ses_parent" },
    { type: "turn.started" },
    {
      type: "item.started",
      item: {
        id: "item_0",
        type: "command_execution",
        command: "git status --short",
        aggregated_output: "",
        exit_code: null,
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_0",
        type: "command_execution",
        command: "git status --short",
        aggregated_output: " M a.txt\n",
        exit_code: 0,
        status: "completed",
      },
    },
    {
      type: "item.started",
      item: {
        id: "item_1",
        type: "command_execution",
        command: "false",
        aggregated_output: "",
        exit_code: null,
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_1",
        type: "command_execution",
        command: "false",
        aggregated_output: "",
        exit_code: 3,
        status: "failed",
      },
    },
    {
      type: "item.started",
      item: {
        id: "item_2",
        type: "file_change",
        changes: [{ path: "/repo/a.txt", kind: "update" }],
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_2",
        type: "file_change",
        changes: [{ path: "/repo/a.txt", kind: "update" }],
        status: "completed",
      },
    },
    {
      type: "item.started",
      item: {
        id: "item_3",
        type: "mcp_tool_call",
        server: "opencode",
        tool: "fixture_lookup",
        arguments: {},
        result: null,
        error: null,
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_3",
        type: "mcp_tool_call",
        server: "opencode",
        tool: "fixture_lookup",
        arguments: {},
        result: null,
        error: { message: "lookup failed" },
        status: "failed",
      },
    },
    {
      type: "item.started",
      item: {
        id: "item_4",
        type: "mcp_tool_call",
        server: "opencode",
        tool: "grep",
        arguments: { pattern: "x" },
        result: null,
        error: null,
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_4",
        type: "mcp_tool_call",
        server: "opencode",
        tool: "grep",
        arguments: { pattern: "x" },
        result: {
          content: [{ type: "text", text: "a.txt:1" }],
          structured_content: null,
        },
        error: null,
        status: "completed",
      },
    },
    {
      type: "item.completed",
      item: { id: "item_5", type: "agent_message", text: fixtureText },
    },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
      },
    },
  ]);
  equal(outcome.saved, fixtureText);
  const start = outcome.requests.find((entry) => entry.path.includes("/start"));
  deepEqual(start?.data, {
    input: {
      sessionID: "ses_parent",
      target: { type: "uncommittedChanges" },
      ephemeral: true,
    },
  });
  const last = outcome.requests.at(-1);
  deepEqual(
    { method: last?.method, path: last?.path },
    { method: "DELETE", path: "/api/session/ses_parent" },
  );
});

await test("a failed review prints the failure twice around the message and leaves the file empty", async () => {
  const human = await review(
    "failed",
    [skip, "--uncommitted", "-o", "result.txt"],
    [],
    {},
  );
  equal(human.code, 1);
  equal(human.stdout, "");
  equal(
    human.stderr,
    `${header(human.directory, "current changes")}${blocks(human.directory)}ERROR: Provider exploded\nopencode\n${interrupted}\nERROR: Provider exploded\n`,
  );
  equal(human.saved, "");
  const json = await review("failed", [
    skip,
    "--json",
    "--uncommitted",
    "-o",
    "result.txt",
  ]);
  equal(json.code, 1);
  const lines = events(json.stdout);
  deepEqual(lines.slice(-3), [
    { type: "error", message: "Provider exploded" },
    {
      type: "item.completed",
      item: { id: "item_5", type: "agent_message", text: interrupted },
    },
    { type: "turn.failed", error: { message: "Provider exploded" } },
  ]);
  equal(json.saved, "");
});

await test("an interrupted review prints the message and turn interrupted, and exits with 1", async () => {
  const human = await review("interrupted", [
    skip,
    "--uncommitted",
    "-o",
    "result.txt",
  ]);
  equal(human.code, 1);
  equal(human.stdout, "");
  match(
    human.stderr,
    new RegExp(`opencode\\n${interrupted}\\nturn interrupted\\n$`),
  );
  equal(human.saved, "");
  const json = await review("interrupted", [skip, "--json", "--uncommitted"]);
  equal(json.code, 1);
  const lines = events(json.stdout);
  deepEqual(lines.at(-1), {
    type: "item.completed",
    item: { id: "item_5", type: "agent_message", text: interrupted },
  });
  equal(
    lines.some(
      (line) =>
        String(line["type"]).startsWith("turn.") &&
        line["type"] !== "turn.started",
    ),
    false,
  );
});

await test("a review that completed with no answer prints the interrupted text and succeeds", async () => {
  const outcome = await review("empty", [
    skip,
    "--uncommitted",
    "-o",
    "result.txt",
  ]);
  equal(outcome.code, 0);
  equal(outcome.stdout, `${interrupted}\n`);
  equal(outcome.saved, interrupted);
  const quiet = await review("quiet", [skip, "--uncommitted"]);
  equal(quiet.code, 0);
});

await test("the first Ctrl+C cancels the review and exits as interrupted", async () => {
  const outcome = await review(
    "hang-progress",
    [skip, "--uncommitted", "-o", "result.txt"],
    ["/api/rpc/review/progress"],
  );
  equal(outcome.code, 1);
  match(outcome.calls, /\/api\/rpc\/review\/cancel/);
  equal(outcome.stdout, "");
  match(outcome.stderr, /turn interrupted\n$/);
  equal(outcome.saved, "");
});

await test("a Ctrl+C before the review is admitted exits with 130 and prints nothing", async () => {
  const session = await review(
    "hang-session",
    [skip, "--uncommitted"],
    ["/api/session"],
  );
  equal(session.code, 130);
  equal(session.stdout, "");
  equal(session.stderr, "");
  equal(session.calls.includes("/api/rpc/review/start"), false);
});

await test("a Ctrl+C while the review is starting cancels it once OpenCode admits it", async () => {
  const outcome = await review(
    "slow-start",
    [skip, "--uncommitted"],
    ["/review/start"],
  );
  equal(outcome.code, 1);
  equal(outcome.stdout, "");
  equal(outcome.calls.includes("/api/rpc/review/cancel"), true);
  match(outcome.stderr, /turn interrupted\n$/);
});

await test("a second Ctrl+C stops a review whose start never answers", async () => {
  const outcome = await review(
    "hang-start",
    [skip, "--uncommitted", "--json"],
    ["/review/start", "/review/start"],
  );
  equal(outcome.code, 130);
  equal(outcome.stdout, '{"type":"thread.started","thread_id":"ses_parent"}\n');
  equal(outcome.calls.includes("/api/rpc/review/cancel"), false);
});

await test("a second Ctrl+C stops a review whose cancellation never answers", async () => {
  const outcome = await review(
    "hang-cancel",
    [skip, "--uncommitted"],
    ["/api/rpc/review/progress", "/api/rpc/review/cancel"],
  );
  equal(outcome.code, 130);
});

await test("OPENCODE_REVIEW_SERVER selects the OpenCode server", async () => {
  const outcome = await review("ok", [skip, "--uncommitted"], [], {
    env: { OPENCODE_REVIEW_SERVER: "http://127.0.0.1:4096" },
  });
  equal(outcome.code, 0);
  equal(outcome.requests.length > 0, true);
  for (const entry of outcome.requests)
    equal(entry.server, "http://127.0.0.1:4096");
});

await test("a review that is still starting is retried until OpenCode accepts it", async () => {
  const outcome = await review("unavailable", [skip, "--uncommitted"]);
  equal(outcome.code, 0);
  equal(
    outcome.calls.split("\n").filter((call) => call.includes("/start")).length,
    3,
  );
});

await test("errors from OpenCode reach the user with the Error prefix", async () => {
  const rejected = await review("rejected", [skip, "--base", " "]);
  equal(rejected.code, 1);
  equal(rejected.stdout, "");
  match(rejected.stderr, /^OpenCode Review v/);
  match(
    rejected.stderr,
    /user\nchanges against ' '\nError: branch must not be empty\n$/,
  );
  equal(rejected.calls.includes("/wait"), false);

  const stderr = await review("stderr", [skip, "--uncommitted"]);
  equal(stderr.code, 1);
  match(stderr.stderr, /Error: boom\n$/);

  const garbage = await review("garbage", [skip, "--uncommitted"]);
  equal(garbage.code, 1);
  match(garbage.stderr, /^Error: Unexpected token/);

  const malformed = await review("bad-session", [skip, "--uncommitted"]);
  equal(malformed.code, 1);
  match(malformed.stderr, /^Error: /);
  equal(malformed.calls.includes("/start"), false);

  const json = await review("rejected", [skip, "--json", "--base", " "]);
  equal(json.code, 1);
  equal(json.stdout, '{"type":"thread.started","thread_id":"ses_parent"}\n');
});

await test("a session that cannot be removed after an ephemeral review fails the command", async () => {
  const outcome = await review("delete-fails", [
    skip,
    "--ephemeral",
    "--uncommitted",
  ]);
  equal(outcome.code, 1);
  match(outcome.stderr, /Error: cannot delete\n$/);
});

await test("the last message file is opened before the review and a failure to open it is reported", async () => {
  const outcome = await review("ok", [
    skip,
    "--uncommitted",
    "-o",
    "missing/result.txt",
  ]);
  equal(outcome.code, 1);
  match(
    outcome.stderr,
    /^Error: Failed to open last message file "missing\/result\.txt": No such file or directory \(os error 2\)\n$/,
  );
  deepEqual(outcome.requests, []);
});

await test("color can be forced on for the blocks written to stderr", async () => {
  const outcome = await review("ok", [
    skip,
    "--uncommitted",
    "--color",
    "always",
  ]);
  equal(outcome.code, 0);
  ok(outcome.stderr.includes("\u001b[1mworkdir:\u001b[0m "));
  ok(outcome.stderr.includes("\u001b[3m\u001b[35mopencode\u001b[0m\n"));
  const never = await review("ok", [skip, "--uncommitted", "--color", "never"]);
  equal(never.stderr.includes("\u001b"), false);
});
