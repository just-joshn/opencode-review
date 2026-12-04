import { equal, match } from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const interrupted =
  "Review was interrupted. Please re-run /review and wait for it to complete.";

const server = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const state = process.env.FAKE_STATE;
const mode = process.env.FAKE_MODE;
const args = process.argv.slice(2);
const path = args[args.indexOf("api") + 2];
appendFileSync(join(state, "calls"), path + "\\n");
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
if (args.includes("DELETE")) process.exit(0);
if (path === "/api/session") {
  if (mode === "hang-session") await hang();
  reply({ data: { id: "ses_parent", projectID: "prj" } });
} else if (path.startsWith("/api/rpc/review/start")) {
  reply({ output: run });
} else if (path.startsWith("/api/rpc/review/cancel")) {
  if (mode === "hang-cancel") await hang();
  writeFileSync(join(state, "cancelled"), "");
  reply({ output: { interrupted: true } });
} else if (path.startsWith("/api/rpc/review/wait")) {
  if (mode === "failed") reply(exited("failed", "Review failed text."));
  else if (existsSync(join(state, "cancelled"))) reply(exited("interrupted", ${JSON.stringify(interrupted)}));
  else await hang();
}
`;

interface Outcome {
  code: number | null;
  stdout: string;
  saved: string | undefined;
  calls: string;
}

async function review(
  mode: string,
  args: string[],
  interrupts: readonly string[] = [],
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
  const child = spawn(
    process.execPath,
    [cli, "--skip-git-repo-check", ...args, "Check output"],
    {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        FAKE_MODE: mode,
        FAKE_STATE: directory,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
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
    const output = join(directory, "result.txt");
    return {
      code,
      stdout,
      saved: existsSync(output) ? readFileSync(output, "utf8") : undefined,
      calls: readFileSync(calls, "utf8"),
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
