import { parseArgs } from "node:util";

/** @param {string} value */
export function trimReviewText(value) {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

const targets = /** @type {const} */ ({
  uncommitted: { type: "boolean" },
  base: { type: "string" },
  commit: { type: "string" },
  title: { type: "string" },
});

/**
 * @param {{uncommitted?: boolean | undefined, base?: string | undefined, commit?: string | undefined, title?: string | undefined}} values
 * @param {string[]} positionals
 * @param {() => string} readStdin
 * @returns {import("./schema.js").ReviewTarget}
 */
function resolveTarget(values, positionals, readStdin) {
  const count =
    Number(values.uncommitted === true) +
    Number(values.base !== undefined) +
    Number(values.commit !== undefined) +
    Number(positionals.length > 0);
  if (count > 1) throw new Error("Specify only one review target.");
  if (values.title !== undefined && values.commit === undefined)
    throw new Error("--title requires --commit.");
  if (values.uncommitted === true) return { type: "uncommittedChanges" };
  if (values.base !== undefined) {
    const branch = trimReviewText(values.base);
    if (!branch) throw new Error("branch must not be empty");
    return { type: "baseBranch", branch };
  }
  if (values.commit !== undefined) {
    const sha = trimReviewText(values.commit);
    if (!sha) throw new Error("sha must not be empty");
    return { type: "commit", sha, title: values.title };
  }
  if (!positionals.length) {
    throw new Error(
      "Specify --uncommitted, --base, --commit, or provide custom review instructions",
    );
  }
  const instructions = trimReviewText(
    positionals.length === 1 && positionals[0] === "-"
      ? readStdin()
      : positionals.join(" "),
  );
  if (!instructions) throw new Error("Review prompt cannot be empty");
  return { type: "custom", instructions };
}

/** @param {string[]} args @param {() => string} readStdin */
export function targetFromArgs(args, readStdin) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: targets,
  });
  return resolveTarget(values, positionals, readStdin);
}

/** @param {string[]} args @param {() => string} readStdin */
export function cliArguments(args, readStdin) {
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  const expanded = options.flatMap((arg) =>
    /^(?:--worktree|-w)=/.test(arg)
      ? ["--worktree", "--worktree-name", arg.slice(arg.indexOf("=") + 1)]
      : [arg],
  );
  const { values, positionals } = parseArgs({
    args: separator === -1 ? expanded : [...expanded, ...args.slice(separator)],
    allowPositionals: true,
    options: {
      ...targets,
      help: { type: "boolean", short: "h" },
      model: { type: "string", short: "m" },
      json: { type: "boolean" },
      ephemeral: { type: "boolean" },
      worktree: { type: "boolean", short: "w" },
      "worktree-name": { type: "string" },
      "skip-git-repo-check": { type: "boolean" },
      "output-last-message": { type: "string", short: "o" },
    },
  });
  if (values.help === true) return { help: /** @type {const} */ (true) };
  const [, providerID, id, variant] =
    values.model?.match(/^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/) ?? [];
  if (
    values.model !== undefined &&
    (providerID === undefined || id === undefined)
  ) {
    throw new Error(
      "--model must use provider/model or provider/model#variant",
    );
  }
  return {
    target: resolveTarget(values, positionals, readStdin),
    model:
      providerID === undefined || id === undefined
        ? undefined
        : { providerID, id, variant },
    json: values.json,
    ephemeral: values.ephemeral,
    worktree:
      values.worktree === true ? { name: values["worktree-name"] } : undefined,
    skipGitRepoCheck: values["skip-git-repo-check"],
    output: values["output-last-message"],
  };
}

/** @param {string} text @returns {import("./schema.js").ReviewTarget} */
export function targetFromText(text) {
  const instructions = trimReviewText(text);
  if (!instructions) throw new Error("Review prompt cannot be empty");
  if (!instructions.startsWith("--")) return { type: "custom", instructions };
  return targetFromArgs(commandWords(instructions), () => {
    throw new Error("Read stdin with the opencode-review executable");
  });
}

/** @param {string} text */
export function commandWords(text) {
  const words = [];
  const pattern = /\s*((?:[^\s'"\\]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.)+)/gy;
  const source = text.trim();
  while (pattern.lastIndex < source.length) {
    const token = pattern.exec(source)?.[1];
    if (token === undefined) throw new Error("Unclosed quote or escape");
    words.push(
      token.replace(
        /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
        (
          match,
          /** @type {string | undefined} */ single,
          /** @type {string | undefined} */ double,
          /** @type {string | undefined} */ escaped,
        ) => single ?? double?.replace(/\\(.)/g, "$1") ?? escaped ?? match,
      ),
    );
  }
  return words;
}
