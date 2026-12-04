import { deepEqual, equal, ok, rejects, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cliArguments,
  targetFromArgs,
  targetFromText,
} from "../src/arguments.mjs";
import {
  currentBranch,
  localBranches,
  mergeBase,
  recentCommits,
} from "../src/git.js";
import {
  formatExit,
  formatFindings,
  normalizeTarget,
  parseOutput,
  rubric,
  targetHint,
  targetPrompt,
} from "../src/review.js";

const literal = (name: string) => readFileSync(join("prompts", name), "utf8");

await test("the documented targets produce the original prompts and hints", () => {
  equal(rubric, literal("review-rubric.txt"));
  equal(
    targetPrompt({ type: "uncommittedChanges" }),
    literal("target-uncommitted.txt"),
  );
  const base = normalizeTarget({ type: "baseBranch", branch: " main " });
  equal(targetHint(base), "changes against 'main'");
  equal(
    targetPrompt(base, "abcdef0"),
    literal("target-base-branch.txt")
      .replaceAll("{{base_branch}}", "main")
      .replaceAll("{{merge_base_sha}}", "abcdef0"),
  );
  equal(
    targetPrompt(base),
    literal("target-base-branch-fallback.txt").replaceAll("{{branch}}", "main"),
  );
  const commit = normalizeTarget({
    type: "commit",
    sha: " 1234567890 ",
    title: " Change output ",
  });
  equal(targetHint(commit), "commit 1234567: Change output");
  equal(
    targetPrompt(commit),
    literal("target-commit-with-title.txt")
      .replace("{{sha}}", "1234567890")
      .replace("{{title}}", "Change output"),
  );
  equal(
    targetPrompt(
      normalizeTarget({ type: "commit", sha: "1234567890", title: " " }),
    ),
    literal("target-commit.txt").replace("{{sha}}", "1234567890"),
  );
  equal(
    targetPrompt(
      normalizeTarget({ type: "custom", instructions: " Check output \n" }),
    ),
    "Check output",
  );
  equal(
    targetPrompt(
      normalizeTarget({
        type: "custom",
        instructions: "\u0085Check output\u0085",
      }),
    ),
    "Check output",
  );
  throws(
    () => normalizeTarget({ type: "baseBranch", branch: " " }),
    /branch must not be empty/,
  );
  throws(
    () => normalizeTarget({ type: "commit", sha: " " }),
    /sha must not be empty/,
  );
  throws(
    () => normalizeTarget({ type: "custom", instructions: " " }),
    /instructions must not be empty/,
  );
});

await test("CLI rejects conflicting targets and preserves stdin and inline instructions", () => {
  const stdin = () => " Check output \n";
  throws(
    () =>
      targetFromArgs(
        ["--commit", "HEAD", "--base", "main", "--uncommitted"],
        stdin,
      ),
    /Specify only one review target/,
  );
  throws(
    () => targetFromArgs(["--commit", "HEAD", "--base", "main"], stdin),
    /Specify only one review target/,
  );
  throws(
    () => targetFromArgs(["--uncommitted", "custom"], stdin),
    /Specify only one review target/,
  );
  throws(
    () => targetFromArgs(["--title", "A title"], stdin),
    /--title requires --commit/,
  );
  deepEqual(targetFromArgs(["--commit", "HEAD", "--title", "A title"], stdin), {
    type: "commit",
    sha: "HEAD",
    title: "A title",
  });
  deepEqual(targetFromArgs(["-"], stdin), {
    type: "custom",
    instructions: "Check output",
  });
  throws(
    () => targetFromArgs(["-"], () => " "),
    /Review prompt cannot be empty/,
  );
  throws(
    () => targetFromArgs([], stdin),
    /Specify --uncommitted, --base, --commit/,
  );
  deepEqual(
    targetFromText('Check the author\'s "retry" logic\nand the tests.'),
    {
      type: "custom",
      instructions: 'Check the author\'s "retry" logic\nand the tests.',
    },
  );
});

await test("review output accepts fenced JSON and preserves the documented text and XML renderings", () => {
  const finding = {
    title: "[P2] Keep values",
    body: "The supplied value is lost.\r\nKeep it here.\n",
    confidence_score: 0.75,
    priority: 2,
    code_location: {
      absolute_file_path: "/repo/file.ts",
      line_range: { start: 3, end: 4 },
    },
  };
  const output = {
    findings: [finding],
    overall_correctness: "patch is incorrect",
    overall_explanation: "  One regression.  ",
    overall_confidence_score: 0.75,
  };
  deepEqual(parseOutput(JSON.stringify(output)), output);
  const parsed = parseOutput(
    `Prose\n\`\`\`json\n${JSON.stringify(output)}\n\`\`\``,
  );
  deepEqual(parsed, output);
  const comment =
    "[P2] Keep values — /repo/file.ts:3-4\n  The supplied value is lost.\n  Keep it here.";
  const block = `Review comment:\n\n- ${comment}`;
  deepEqual(formatExit(parsed), {
    context: literal("exit-success.xml").replace(
      "{{results}}",
      `One regression.\n\n${block}`,
    ),
    text: `One regression.\n\n${block}`,
    review: `One regression.\n\n${block}`,
  });
  equal(
    formatFindings([finding, finding], [false]),
    `\nFull review comments:\n\n- [ ] ${comment}\n\n- [x] ${comment}`,
  );
  equal(formatExit(parseOutput("  Plain text.  ")).text, "Plain text.");
  equal(
    formatExit(parseOutput(" ")).text,
    "Reviewer failed to output a response.",
  );
  deepEqual(formatExit(null), {
    context: literal("exit-interrupted.xml"),
    text: literal("exit-interrupted-assistant.txt"),
    review: "Reviewer failed to output a response.",
  });
  for (const priority of [undefined, null, 2147483648]) {
    const raw = JSON.stringify({
      ...output,
      findings: [{ ...finding, priority }],
    });
    deepEqual(parseOutput(raw), {
      findings: [],
      overall_correctness: "",
      overall_explanation: raw,
      overall_confidence_score: 0,
    });
  }
});

await test("slash arguments preserve quoting and reject unavailable input sources", () => {
  deepEqual(targetFromText("--uncommitted"), { type: "uncommittedChanges" });
  deepEqual(targetFromText("--base 'release/next'"), {
    type: "baseBranch",
    branch: "release/next",
  });
  deepEqual(targetFromText(String.raw`--commit HEAD --title "Fix \"retry\""`), {
    type: "commit",
    sha: "HEAD",
    title: 'Fix "retry"',
  });
  deepEqual(targetFromText(String.raw`--commit HEAD --title Fix\ retry`), {
    type: "commit",
    sha: "HEAD",
    title: "Fix retry",
  });
  throws(() => targetFromText('--base "main'), /Unclosed quote or escape/);
  throws(
    () => targetFromText("-- -"),
    /Read stdin with the opencode-review executable/,
  );
  throws(() => targetFromText(" "), /Review prompt cannot be empty/);
  throws(() => targetFromText('--base " "'), /branch must not be empty/);
  throws(() => targetFromText('--commit " "'), /sha must not be empty/);
});

await test("headless flags leave the selected review target and native model variant intact", () => {
  deepEqual(
    cliArguments(
      [
        "--commit",
        " HEAD ",
        "--title",
        "A title",
        "-w=topic",
        "-m",
        "fixture/reviewer#high",
        "--json",
        "--ephemeral",
        "-o",
        "result.txt",
      ],
      () => "",
    ),
    {
      target: { type: "commit", sha: "HEAD", title: "A title" },
      worktree: { name: "topic" },
      model: { providerID: "fixture", id: "reviewer", variant: "high" },
      json: true,
      ephemeral: true,
      skipGitRepoCheck: undefined,
      output: "result.txt",
    },
  );
  throws(
    () => cliArguments(["--uncommitted", "-m", "reviewer"], () => ""),
    /--model must use/,
  );
  deepEqual(
    cliArguments(["--help"], () => ""),
    { help: true },
  );
  const literalTarget = cliArguments(
    ["--skip-git-repo-check", "--", "--base main"],
    () => "",
  );
  equal(literalTarget.help, undefined);
  deepEqual(literalTarget.target, {
    type: "custom",
    instructions: "--base main",
  });
  equal(literalTarget.skipGitRepoCheck, true);
});

await test("base resolution follows the upstream only when ahead, and has a no-base fallback", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-review-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", directory, ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-b", "main");
    equal(await mergeBase(directory, "main"), undefined);
    equal(await currentBranch(directory), "main");
    deepEqual(await localBranches(directory), []);
    deepEqual(await recentCommits(directory), []);
    git("config", "user.name", "Review Fixture");
    git("config", "user.email", "review@example.com");
    git("commit", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    equal(await mergeBase(directory, "main"), base);
    git("switch", "-c", "feature");
    git("commit", "--allow-empty", "-m", "upstream");
    const upstream = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "local feature");
    git("config", "remote.origin.url", directory);
    git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git("update-ref", "refs/remotes/origin/main", base);
    git("branch", "--set-upstream-to=origin/main", "main");
    equal(await mergeBase(directory, "main"), base);
    git("update-ref", "refs/remotes/origin/main", upstream);
    equal(await mergeBase(directory, "main"), upstream);
    equal(await mergeBase(directory, "missing"), undefined);
    deepEqual(await localBranches(directory), ["main", "feature"]);
    deepEqual((await recentCommits(directory)).slice(1), [
      { sha: upstream, title: "upstream" },
      { sha: base, title: "base" },
    ]);
    git("switch", "--orphan", "unrelated");
    git("commit", "--allow-empty", "-m", "unrelated root");
    await rejects(
      mergeBase(directory, "main"),
      /^Error: git command `git -c safe\.bareRepository=explicit -c core\.hooksPath=\/dev\/null .* merge-base -- [0-9a-f]{40} [0-9a-f]{40}` failed with status exit status: 1: $/,
    );
    git("branch", "-m", "main", "base");
    deepEqual(await localBranches(directory), ["base", "feature", "unrelated"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

await test("a user abort stops a Git listing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-review-"));
  try {
    execFileSync("git", ["init", "-q", directory]);
    await rejects(recentCommits(directory, AbortSignal.abort()), {
      name: "AbortError",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

await test("a merge base outside a repository names the directory", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-review-"));
  try {
    await rejects(
      mergeBase(directory, "main"),
      (error: unknown) =>
        error instanceof Error &&
        error.message ===
          `${JSON.stringify(directory)} is not a git repository`,
    );
    await rejects(
      mergeBase(join(directory, "missing"), "main"),
      /is not a git repository|ENOENT/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

await test("listings are empty when git is missing and no branch is current when detached", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-review-"));
  const path = process.env["PATH"];
  try {
    execFileSync("git", ["init", "-q", "-b", "main", directory]);
    execFileSync(
      "git",
      [
        "-C",
        directory,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "base",
      ],
      { encoding: "utf8" },
    );
    equal(await currentBranch(directory), "main");
    execFileSync("git", ["-C", directory, "checkout", "-q", "--detach"]);
    equal(await currentBranch(directory), undefined);
    process.env["PATH"] = join(directory, "no-such-bin");
    equal(await currentBranch(directory), undefined);
    deepEqual(await localBranches(directory), []);
    deepEqual(await recentCommits(directory), []);
  } finally {
    if (path === undefined) delete process.env["PATH"];
    else process.env["PATH"] = path;
    rmSync(directory, { recursive: true, force: true });
  }
});

await test("a listing that hangs is cut off after five seconds as an empty result", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-review-"));
  const path = process.env["PATH"];
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 30\n", {
      mode: 0o755,
    });
    process.env["PATH"] = bin;
    const started = Date.now();
    const [branch, branches, commits] = await Promise.all([
      currentBranch(directory),
      localBranches(directory),
      recentCommits(directory),
    ]);
    equal(branch, undefined);
    deepEqual(branches, []);
    deepEqual(commits, []);
    const elapsed = Date.now() - started;
    ok(elapsed >= 4_900 && elapsed < 15_000, String(elapsed));
  } finally {
    if (path === undefined) delete process.env["PATH"];
    else process.env["PATH"] = path;
    rmSync(directory, { recursive: true, force: true });
  }
});
