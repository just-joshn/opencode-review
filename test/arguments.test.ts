import { deepEqual, equal, match, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  helpText,
  parseArguments,
  targetHint,
  usageError,
} from "../src/arguments.mjs";

function render(args: string[]) {
  const parsed = parseArguments(args);
  if (parsed.kind !== "error") throw new Error(`Parsed as ${parsed.kind}`);
  return usageError(parsed);
}

const more = "\nFor more information, try '--help'.\n";
const cases: [string, string[], string][] = [
  [
    "a second positional",
    ["a", "b"],
    `error: unexpected argument 'b' found\n\nUsage: opencode-review [OPTIONS] [PROMPT]\n${more}`,
  ],
  [
    "a title without a commit",
    ["--title", "x"],
    `error: the following required arguments were not provided:\n  --commit <SHA>\n\nUsage: opencode-review --commit <SHA> --title <TITLE> [PROMPT]\n${more}`,
  ],
  [
    "a title and other options without a commit",
    ["--json", "--title", "x"],
    `error: the following required arguments were not provided:\n  --commit <SHA>\n\nUsage: opencode-review --commit <SHA> --json --title <TITLE> [PROMPT]\n${more}`,
  ],
  [
    "an output file without a value",
    ["-o", "--uncommitted"],
    `error: a value is required for '--output-last-message <FILE>' but none was supplied\n${more}`,
  ],
  [
    "an empty output file",
    ["-o", "", "--uncommitted"],
    `error: a value is required for '--output-last-message <FILE>' but none was supplied\n${more}`,
  ],
  [
    "a base without a value",
    ["--base"],
    `error: a value is required for '--base <BRANCH>' but none was supplied\n${more}`,
  ],
  [
    "a model without a value",
    ["-m"],
    `error: a value is required for '--model <MODEL>' but none was supplied\n${more}`,
  ],
  [
    "an unknown flag",
    ["--x"],
    `error: unexpected argument '--x' found\n\n  tip: to pass '--x' as a value, use '-- --x'\n\nUsage: opencode-review [OPTIONS] [PROMPT]\n${more}`,
  ],
  [
    "an unknown short flag",
    ["-o", "f", "-x"],
    `error: unexpected argument '-x' found\n\n  tip: to pass '-x' as a value, use '-- -x'\n\nUsage: opencode-review [OPTIONS] [PROMPT]\n${more}`,
  ],
  [
    "uncommitted with a base",
    ["--uncommitted", "--base", "y"],
    `error: the argument '--uncommitted' cannot be used with '--base <BRANCH>'\n\nUsage: opencode-review --uncommitted [PROMPT]\n${more}`,
  ],
  [
    "a base with uncommitted",
    ["--base", "y", "--uncommitted"],
    `error: the argument '--base <BRANCH>' cannot be used with '--uncommitted'\n\nUsage: opencode-review --base <BRANCH> [PROMPT]\n${more}`,
  ],
  [
    "a commit with a base",
    ["--commit", "a", "--base", "b"],
    `error: the argument '--commit <SHA>' cannot be used with '--base <BRANCH>'\n\nUsage: opencode-review --commit <SHA> [PROMPT]\n${more}`,
  ],
  [
    "a prompt with a base",
    ["foo", "-m", "x", "--base", "y"],
    `error: the argument '[PROMPT]' cannot be used with '--base <BRANCH>'\n\nUsage: opencode-review --model <MODEL> <PROMPT>\n${more}`,
  ],
  [
    "a base with a prompt",
    ["--uncommitted", "foo"],
    `error: the argument '--uncommitted' cannot be used with '[PROMPT]'\n\nUsage: opencode-review --uncommitted [PROMPT]\n${more}`,
  ],
  [
    "a prompt after the separator",
    ["--base", "x", "--", "foo"],
    `error: the argument '--base <BRANCH>' cannot be used with '[PROMPT]'\n\nUsage: opencode-review --base <BRANCH> [PROMPT]\n${more}`,
  ],
  [
    "three targets",
    ["--base", "y", "-m", "z", "--uncommitted", "--commit", "q"],
    `error: the argument '--base <BRANCH>' cannot be used with:\n  --uncommitted\n  --commit <SHA>\n\nUsage: opencode-review --base <BRANCH> --model <MODEL> [PROMPT]\n${more}`,
  ],
  [
    "other options before the conflict",
    ["--uncommitted", "--json", "--base", "y"],
    `error: the argument '--uncommitted' cannot be used with '--base <BRANCH>'\n\nUsage: opencode-review --uncommitted --json [PROMPT]\n${more}`,
  ],
  [
    "a repeated flag",
    ["--uncommitted", "--uncommitted"],
    `error: the argument '--uncommitted' cannot be used multiple times\n\nUsage: opencode-review [OPTIONS] [PROMPT]\n${more}`,
  ],
  [
    "a repeated option",
    ["--base", "a", "--base", "b"],
    `error: the argument '--base <BRANCH>' cannot be used multiple times\n\nUsage: opencode-review [OPTIONS] [PROMPT]\n${more}`,
  ],
  [
    "a value for a flag",
    ["--uncommitted=x"],
    `error: unexpected value 'x' for '--uncommitted' found; no more were expected\n\nUsage: opencode-review --uncommitted [PROMPT]\n${more}`,
  ],
  [
    "a bad color",
    ["--color", "foo", "--uncommitted"],
    `error: invalid value 'foo' for '--color <COLOR>'\n  [possible values: always, never, auto]\n${more}`,
  ],
];

for (const [name, args, expected] of cases) {
  await test(`${name} is reported the way the reference reports it`, () => {
    equal(render(args), expected);
  });
}

await test("a title with another target is accepted and ignored", () => {
  const parsed = parseArguments(["--title", "x", "--uncommitted"]);
  equal(parsed.kind, "run");
});

await test("options are read in every spelling and defaults are filled in", () => {
  const parsed = parseArguments([
    "--commit=HEAD",
    "--title",
    "A title",
    "-mfixture/reviewer#high",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "-o",
    "result.txt",
    "--color=always",
    "-w=topic",
  ]);
  if (parsed.kind !== "run") throw new Error("Expected a run");
  deepEqual(parsed.options, {
    uncommitted: false,
    commit: "HEAD",
    title: "A title",
    model: "fixture/reviewer#high",
    worktree: true,
    skipGitRepoCheck: true,
    ephemeral: true,
    color: "always",
    json: true,
    output: "result.txt",
  });
  const bare = parseArguments(["--uncommitted"]);
  if (bare.kind !== "run") throw new Error("Expected a run");
  deepEqual(bare.options, {
    uncommitted: true,
    worktree: false,
    skipGitRepoCheck: false,
    ephemeral: false,
    color: "auto",
    json: false,
  });
});

await test("a prompt may start with dashes after the separator or be a lone dash", () => {
  for (const [args, prompt] of [
    [["--", "--base main"], "--base main"],
    [["-"], "-"],
    [["Check the parser"], "Check the parser"],
  ] as const) {
    const parsed = parseArguments(args);
    if (parsed.kind !== "run") throw new Error("Expected a run");
    equal(parsed.options.prompt, prompt);
  }
  const value = parseArguments(["--base", "-"]);
  if (value.kind !== "run") throw new Error("Expected a run");
  equal(value.options.base, "-");
});

await test("help wins over later arguments and lists the real options", () => {
  deepEqual(parseArguments(["-h", "--bogus"]), { kind: "help" });
  deepEqual(parseArguments(["--help"]), { kind: "help" });
  match(
    helpText,
    /^Run a code review against the current repository\n\nUsage: opencode-review \[OPTIONS\] \[PROMPT\]\n\nArguments:\n/,
  );
  for (const text of [
    "Options:",
    "--uncommitted",
    "--base <BRANCH>",
    "--commit <SHA>",
    "--title <TITLE>",
    "-m, --model <MODEL>",
    "--skip-git-repo-check",
    "--ephemeral",
    "--color <COLOR>",
    "[possible values: always, never, auto]",
    "--json",
    "-o, --output-last-message <FILE>",
    "-h, --help",
  ])
    ok(helpText.includes(text), text);
  equal(helpText.includes("worktree"), false);
  match(helpText, /no `\.git` file or directory exists/);
});

await test("each target has the hint a user would expect", () => {
  equal(targetHint({ type: "uncommittedChanges" }), "current changes");
  equal(targetHint({ type: "baseBranch", branch: "" }), "changes against ''");
  equal(
    targetHint({ type: "commit", sha: "1234567890", title: "Fix it" }),
    "commit 1234567: Fix it",
  );
  equal(targetHint({ type: "commit", sha: "1234567890" }), "commit 1234567");
  equal(targetHint({ type: "custom", instructions: "Look" }), "Look");
});
