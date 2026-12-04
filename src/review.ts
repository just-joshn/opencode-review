import { existsSync, readFileSync } from "node:fs";
import type { z } from "zod";
import { trimReviewText } from "./arguments.mjs";
import { reviewOutput, type finding, type ReviewTarget } from "./schema.js";

type Finding = z.infer<typeof finding>;
type ReviewOutput = z.infer<typeof reviewOutput>;

function loadPrompt(name: string) {
  const source = new URL(`../prompts/${name}`, import.meta.url);
  const compiledTest = new URL(`../../prompts/${name}`, import.meta.url);
  return readFileSync(existsSync(source) ? source : compiledTest, "utf8");
}

function template(name: string, keys: readonly string[]) {
  const source = loadPrompt(name).replace(/\r\n?/g, "\n");
  const placeholder = /\{\{([a-z_]+)\}\}/g;
  const found = [...source.matchAll(placeholder)].map(
    (match) => match[1] ?? "",
  );
  if (
    found.some((key) => !keys.includes(key)) ||
    keys.some((key) => !found.includes(key)) ||
    /\{\{|\}\}/.test(source.replace(placeholder, ""))
  ) {
    throw new Error(`${name} prompt must parse`);
  }
  return (values: Record<string, string> = {}) =>
    source.replace(placeholder, (match, key: string) => values[key] ?? match);
}

export const rubric = loadPrompt("review-rubric.txt");
const uncommitted = template("target-uncommitted.txt", []);
const base = template("target-base-branch.txt", [
  "base_branch",
  "merge_base_sha",
]);
const baseFallback = template("target-base-branch-fallback.txt", ["branch"]);
const commit = template("target-commit.txt", ["sha"]);
const titledCommit = template("target-commit-with-title.txt", ["sha", "title"]);
const success = template("exit-success.xml", ["results"]);
const interrupted = template("exit-interrupted.xml", []);
const interruptedText = loadPrompt("exit-interrupted-assistant.txt");

export function normalizeTarget(target: ReviewTarget): ReviewTarget {
  switch (target.type) {
    case "uncommittedChanges":
      return target;
    case "baseBranch": {
      const branch = trimReviewText(target.branch);
      if (!branch) throw new Error("branch must not be empty");
      return { type: target.type, branch };
    }
    case "commit": {
      const sha = trimReviewText(target.sha);
      if (!sha) throw new Error("sha must not be empty");
      const title = trimReviewText(target.title ?? "");
      return title !== ""
        ? { type: target.type, sha, title }
        : { type: target.type, sha };
    }
    case "custom": {
      const instructions = trimReviewText(target.instructions);
      if (!instructions) throw new Error("instructions must not be empty");
      return { type: target.type, instructions };
    }
  }
}

export function targetHint(target: ReviewTarget) {
  switch (target.type) {
    case "uncommittedChanges":
      return "current changes";
    case "baseBranch":
      return `changes against '${target.branch}'`;
    case "commit": {
      const short = Array.from(target.sha).slice(0, 7).join("");
      return (target.title ?? "") === ""
        ? `commit ${short}`
        : `commit ${short}: ${target.title ?? ""}`;
    }
    case "custom":
      return target.instructions;
  }
}

export function targetPrompt(target: ReviewTarget, mergeBase?: string) {
  switch (target.type) {
    case "uncommittedChanges":
      return uncommitted();
    case "baseBranch":
      return mergeBase === undefined || mergeBase === ""
        ? baseFallback({ branch: target.branch })
        : base({ base_branch: target.branch, merge_base_sha: mergeBase });
    case "commit": {
      const title = target.title ?? "";
      return title === ""
        ? commit({ sha: target.sha })
        : titledCommit({ sha: target.sha, title });
    }
    case "custom":
      return target.instructions;
  }
}

export function parseOutput(raw: string): ReviewOutput {
  const parse = (text: string) => {
    try {
      return reviewOutput.safeParse(JSON.parse(text)).data;
    } catch {
      return undefined;
    }
  };
  const whole = parse(raw);
  if (whole) return whole;
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  return (
    (first >= 0 && last > first
      ? parse(raw.slice(first, last + 1))
      : undefined) ?? {
      findings: [],
      overall_correctness: "",
      overall_explanation: raw,
      overall_confidence_score: 0,
    }
  );
}

export function formatFindings(
  findings: readonly Finding[],
  selected?: readonly boolean[],
) {
  const lines = [
    "",
    findings.length < 2 ? "Review comment:" : "Full review comments:",
  ];
  for (const [index, item] of findings.entries()) {
    const {
      absolute_file_path: file,
      line_range: { start, end },
    } = item.code_location;
    const checkbox = selected
      ? selected[index] === false
        ? "[ ] "
        : "[x] "
      : "";
    lines.push(
      "",
      `- ${checkbox}${item.title} — ${file}:${String(start)}-${String(end)}`,
    );
    if (item.body) {
      const body = item.body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      for (const line of body) lines.push(`  ${line.replace(/\r?\n$/, "")}`);
    }
  }
  return lines.join("\n");
}

export function formatExit(output: ReviewOutput | null) {
  if (!output) {
    return {
      context: interrupted(),
      text: interruptedText,
      review: "Reviewer failed to output a response.",
    };
  }
  const explanation = trimReviewText(output.overall_explanation);
  const findings = output.findings.length
    ? formatFindings(output.findings)
    : "";
  const text =
    [explanation, trimReviewText(findings)].filter(Boolean).join("\n\n") ||
    "Reviewer failed to output a response.";
  return {
    context: success({
      results: explanation + (findings ? `\n${findings}` : ""),
    }),
    text,
    review: text,
  };
}
