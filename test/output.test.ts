import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { humanReporter, jsonReporter, styler } from "../src/output.mjs";

const event = z.object({ item: z.object({ id: z.string() }).optional() });
const item = {
  seq: 1,
  callID: "c1",
  tool: "shell",
  state: "completed" as const,
  input: { command: "ls" },
  output: "a\n",
  metadata: { exit: 0 },
  startedAt: 1,
  endedAt: 2,
};

function reporter(stdoutTerminal: boolean, stderrTerminal: boolean) {
  const written: string[] = [];
  return {
    written,
    reporter: humanReporter({
      write: (text) => {
        written.push(text);
      },
      color: false,
      version: "1.2.3",
      directory: "/work",
      stdoutTerminal,
      stderrTerminal,
    }),
  };
}

await test("styles compose escape codes only when enabled", () => {
  equal(styler(true)("x", "bold", "red"), "\u001b[1m\u001b[31mx\u001b[0m");
  equal(styler(false)("x", "bold", "red"), "x");
});

await test("the final text goes to stdout unless both streams are terminals", () => {
  const outcome = { status: "completed" as const, text: "Done." };
  equal(reporter(false, true).reporter.finish(outcome), "Done.");
  equal(reporter(true, false).reporter.finish(outcome), "Done.");
  equal(reporter(false, false).reporter.finish(outcome), "Done.");
  const both = reporter(true, true);
  equal(both.reporter.finish(outcome), undefined);
  deepEqual(both.written, ["opencode\nDone.\n"]);
});

await test("a completion with no start still shows the call that began it", () => {
  const { reporter: human, written } = reporter(false, false);
  human.item(item);
  human.item({ ...item, seq: 2 });
  equal(
    written.join(""),
    "exec\nls in /work\n succeeded in 1ms:\na\n\n succeeded in 1ms:\na\n\n",
  );
});

await test("a tool that reports no paths or output prints only its status", () => {
  const { reporter: human, written } = reporter(false, false);
  human.item({
    ...item,
    callID: "c2",
    tool: "write",
    state: "failed",
    input: {},
    output: undefined,
    metadata: undefined,
  });
  equal(written.join(""), "apply patch\npatch: failed\n");
});

await test("the stream keeps one id per call and counts the final message last", () => {
  const lines: string[] = [];
  const json = jsonReporter((text) => {
    lines.push(text);
  });
  json.start({
    sessionID: "ses_1",
    model: "m",
    provider: "p",
    effort: "none",
    hint: "h",
  });
  json.turnStarted();
  json.item({ ...item, state: "started", input: { command: "ls" } });
  json.item(item);
  json.item({
    ...item,
    callID: "c2",
    tool: "read",
    input: {},
    output: undefined,
  });
  equal(json.finish({ status: "completed", text: "ok" }), undefined);
  const ids = lines
    .map((line) => event.parse(JSON.parse(line)))
    .flatMap((entry) => (entry.item ? [entry.item.id] : []));
  deepEqual(ids, ["item_0", "item_0", "item_1", "item_1", "item_2"]);
});
