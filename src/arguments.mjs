/** @param {string} value */
export function trimReviewText(value) {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

/** @param {string} text @returns {import("./schema.js").ReviewTarget} */
export function targetFromText(text) {
  const instructions = trimReviewText(text);
  if (!instructions) throw new Error("Review prompt cannot be empty");
  return { type: "custom", instructions };
}

/** @param {import("./schema.js").ReviewTarget} target */
export function targetHint(target) {
  switch (target.type) {
    case "uncommittedChanges":
      return "current changes";
    case "baseBranch":
      return `changes against '${target.branch}'`;
    case "commit": {
      const short = Array.from(target.sha).slice(0, 7).join("");
      const title = target.title ?? "";
      return title === "" ? `commit ${short}` : `commit ${short}: ${title}`;
    }
    case "custom":
      return target.instructions;
  }
}

/**
 * @typedef {{
 *   long: string;
 *   short?: string;
 *   value?: string;
 *   optionalValue?: boolean;
 * }} Spec
 */

/** @type {readonly Spec[]} */
const specs = [
  { long: "uncommitted" },
  { long: "base", value: "BRANCH" },
  { long: "commit", value: "SHA" },
  { long: "title", value: "TITLE" },
  { long: "model", short: "m", value: "MODEL" },
  { long: "worktree", short: "w", optionalValue: true },
  { long: "skip-git-repo-check" },
  { long: "ephemeral" },
  { long: "color", value: "COLOR" },
  { long: "json" },
  { long: "output-last-message", short: "o", value: "FILE" },
  { long: "help", short: "h" },
];
const colors = ["always", "never", "auto"];
const targetFlags = ["uncommitted", "base", "commit"];
const fallbackUsage = "[OPTIONS] [PROMPT]";

/** @param {Spec} spec */
const display = (spec) =>
  spec.value === undefined
    ? `--${spec.long}`
    : `--${spec.long} <${spec.value}>`;

/**
 * @typedef {{
 *   kind: "error";
 *   message: string;
 *   tip?: string;
 *   usage?: string;
 * }} ParseError
 */

/**
 * @typedef {{
 *   uncommitted: boolean;
 *   base?: string;
 *   commit?: string;
 *   title?: string;
 *   prompt?: string;
 *   model?: string;
 *   worktree: boolean;
 *   skipGitRepoCheck: boolean;
 *   ephemeral: boolean;
 *   color: "always" | "never" | "auto";
 *   json: boolean;
 *   output?: string;
 * }} Options
 */

/**
 * Parses the review command line the way a clap parser does and reports the
 * same errors, in the same order.
 *
 * @param {readonly string[]} args
 * @returns {{ kind: "help" } | ParseError | { kind: "run"; options: Options }}
 */
export function parseArguments(args) {
  /** @type {{ spec: Spec; position: number }[]} */
  const seen = [];
  /** @type {Map<string, string | true>} */
  const values = new Map();
  /** @type {{ value: string; position: number } | undefined} */
  let prompt;
  let position = 0;

  /** @param {Spec | "prompt"} arg */
  const name = (arg) => (arg === "prompt" ? "[PROMPT]" : display(arg));
  /**
   * @param {readonly (Spec | "prompt")[]} used
   * @param {readonly string[]} leading
   */
  const usageOf = (used, leading = []) => {
    const parts = [
      ...leading,
      ...used.filter((arg) => arg !== "prompt").map((arg) => name(arg)),
    ];
    parts.push(used.includes("prompt") ? "<PROMPT>" : "[PROMPT]");
    return parts.join(" ");
  };
  /** @param {string} message @param {string} [usage] @param {string} [tip] @returns {ParseError} */
  const fail = (message, usage, tip) => ({
    kind: "error",
    message,
    ...(usage === undefined ? {} : { usage }),
    ...(tip === undefined ? {} : { tip }),
  });
  /** @param {string} flag @returns {ParseError} */
  const unexpected = (flag) =>
    fail(
      `unexpected argument '${flag}' found`,
      fallbackUsage,
      `to pass '${flag}' as a value, use '-- ${flag}'`,
    );
  /** @param {Spec} spec @returns {ParseError} */
  const missing = (spec) =>
    fail(`a value is required for '${display(spec)}' but none was supplied`);

  /**
   * @param {Spec} spec
   * @param {string | undefined} value
   * @returns {ParseError | undefined}
   */
  const record = (spec, value) => {
    if (spec.long === "help") return undefined;
    if (values.has(spec.long))
      return fail(
        `the argument '${display(spec)}' cannot be used multiple times`,
        fallbackUsage,
      );
    if (spec.long === "color" && !colors.includes(value ?? "")) {
      return fail(
        `invalid value '${value ?? ""}' for '--color <COLOR>'\n  [possible values: ${colors.join(", ")}]`,
      );
    }
    if (spec.long === "output-last-message" && value === "")
      return missing(spec);
    seen.push({ spec, position: (position += 1) });
    values.set(spec.long, value ?? true);
    return undefined;
  };

  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (!literal && token === "--") {
      literal = true;
      continue;
    }
    /** @type {Spec | undefined} */
    let spec;
    /** @type {string | undefined} */
    let inline;
    if (!literal && token.startsWith("--")) {
      const equals = token.indexOf("=");
      const long = equals === -1 ? token.slice(2) : token.slice(2, equals);
      spec = specs.find((entry) => entry.long === long);
      if (spec === undefined) return unexpected(token);
      if (equals !== -1) inline = token.slice(equals + 1);
    } else if (!literal && token.startsWith("-") && token !== "-") {
      spec = specs.find((entry) => entry.short === token[1]);
      if (spec === undefined) return unexpected(token.slice(0, 2));
      const rest = token.slice(2);
      if (rest !== "") inline = rest.startsWith("=") ? rest.slice(1) : rest;
    }
    if (spec === undefined) {
      if (prompt !== undefined)
        return fail(`unexpected argument '${token}' found`, fallbackUsage);
      prompt = { value: token, position: (position += 1) };
      continue;
    }
    if (spec.long === "help") return { kind: "help" };
    if (spec.value === undefined) {
      if (inline !== undefined && spec.optionalValue !== true)
        return fail(
          `unexpected value '${inline}' for '${display(spec)}' found; no more were expected`,
          usageOf([spec]),
        );
      const error = record(spec, inline);
      if (error) return error;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      const next = args[index + 1];
      if (next === undefined || (next.startsWith("-") && next !== "-"))
        return missing(spec);
      value = next;
      index += 1;
    }
    const error = record(spec, value);
    if (error) return error;
  }

  /** @type {{ arg: Spec | "prompt"; position: number }[]} */
  const present = [
    ...seen
      .filter((entry) => targetFlags.includes(entry.spec.long))
      .map((entry) => ({ arg: entry.spec, position: entry.position })),
    ...(prompt === undefined
      ? []
      : [
          {
            arg: /** @type {"prompt"} */ ("prompt"),
            position: prompt.position,
          },
        ]),
  ].sort((left, right) => left.position - right.position);
  const [first, ...others] = present;
  if (first !== undefined && others.length > 0) {
    const excluded = new Set(others.map((entry) => entry.arg));
    /** @type {(Spec | "prompt")[]} */
    const used = seen
      .filter((entry) => !excluded.has(entry.spec))
      .map((entry) => entry.spec);
    if (prompt !== undefined && !excluded.has("prompt")) used.push("prompt");
    const names = others.map((entry) => name(entry.arg));
    const against =
      names.length === 1
        ? `'${names[0] ?? ""}'`
        : `:\n${names.map((entry) => `  ${entry}`).join("\n")}`;
    return fail(
      `the argument '${name(first.arg)}' cannot be used with${names.length === 1 ? " " : ""}${against}`,
      usageOf(used),
    );
  }
  if (values.has("title") && present.length === 0) {
    const used = seen.map((entry) => entry.spec);
    return fail(
      "the following required arguments were not provided:\n  --commit <SHA>",
      usageOf(used, ["--commit <SHA>"]),
    );
  }
  /** @param {string} key */
  const text = (key) => {
    const value = values.get(key);
    return typeof value === "string" ? value : undefined;
  };
  const color = text("color");
  return {
    kind: "run",
    options: {
      uncommitted: values.has("uncommitted"),
      ...optional("base", text("base")),
      ...optional("commit", text("commit")),
      ...optional("title", text("title")),
      ...optional("prompt", prompt?.value),
      ...optional("model", text("model")),
      worktree: values.has("worktree"),
      skipGitRepoCheck: values.has("skip-git-repo-check"),
      ephemeral: values.has("ephemeral"),
      color: color === "always" || color === "never" ? color : "auto",
      json: values.has("json"),
      ...optional("output", text("output-last-message")),
    },
  };
}

/**
 * @template {string} Key
 * @param {Key} key
 * @param {string | undefined} value
 * @returns {{ [Name in Key]?: string }}
 */
function optional(key, value) {
  return value === undefined
    ? {}
    : /** @type {{ [Name in Key]?: string }} */ ({ [key]: value });
}

/** @param {{ message: string; tip?: string; usage?: string }} error */
export function usageError(error) {
  const tip = error.tip === undefined ? "" : `\n  tip: ${error.tip}\n`;
  const usage =
    error.usage === undefined
      ? ""
      : `\nUsage: opencode-review ${error.usage}\n`;
  return `error: ${error.message}\n${tip}${usage}\nFor more information, try '--help'.\n`;
}

export const helpText = `Run a code review against the current repository

Usage: opencode-review ${fallbackUsage}

Arguments:
  [PROMPT]
          Custom review instructions. If \`-\` is used, read from stdin

Options:
      --uncommitted
          Review staged, unstaged, and untracked changes

      --base <BRANCH>
          Review changes against the given base branch

      --commit <SHA>
          Review the changes introduced by a commit

      --title <TITLE>
          Optional commit title to display in the review summary

  -m, --model <MODEL>
          Model the review should use, as provider/model or provider/model#variant

      --skip-git-repo-check
          Allow running when no \`.git\` file or directory exists in the working directory or any parent

      --ephemeral
          Remove the temporary review sessions when the review ends

      --color <COLOR>
          Specifies color settings for use in the output

          [default: auto]
          [possible values: always, never, auto]

      --json
          Print events to stdout as JSONL

  -o, --output-last-message <FILE>
          Specifies file where the last message from the agent should be written

  -h, --help
          Print help
`;
