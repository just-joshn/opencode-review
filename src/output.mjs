const codes = {
  bold: "1",
  dimmed: "2",
  italic: "3",
  red: "31",
  green: "32",
  yellow: "33",
  magenta: "35",
  cyan: "36",
};

/** @param {boolean} enabled */
export function styler(enabled) {
  return (
    /** @type {string} */ text,
    /** @type {(keyof typeof codes)[]} */ ...names
  ) =>
    enabled
      ? `${names.map((name) => `\u001b[${codes[name]}m`).join("")}${text}\u001b[0m`
      : text;
}

/**
 * @typedef {{
 *   seq: number;
 *   callID: string;
 *   tool: string;
 *   state: "started" | "completed" | "failed";
 *   input: Record<string, unknown>;
 *   output?: string | undefined;
 *   error?: string | undefined;
 *   metadata?: Record<string, unknown> | undefined;
 *   startedAt: number;
 *   endedAt?: number | undefined;
 * }} ReviewItem
 */

const fileTools = new Set(["edit", "write", "patch"]);

/**
 * The snapshot of a call as it looked when it began.
 *
 * @param {ReviewItem} item
 * @returns {ReviewItem}
 */
function began(item) {
  return {
    seq: item.seq,
    callID: item.callID,
    tool: item.tool,
    state: "started",
    input: item.input,
    startedAt: item.startedAt,
  };
}

/** @param {ReviewItem} item */
export function itemKind(item) {
  if (item.tool === "shell") return "shell";
  return fileTools.has(item.tool) ? "file" : "tool";
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null;

/** @param {ReviewItem} item */
function commandOf(item) {
  const { command } = item.input;
  return typeof command === "string" ? command : "";
}

/** @param {ReviewItem} item */
function exitCodeOf(item) {
  const code = item.metadata?.["exit"];
  if (typeof code === "number") return code;
  return item.state === "failed" ? 1 : item.state === "completed" ? 0 : null;
}

/** @param {ReviewItem} item */
function pathsOf(item) {
  const found = [];
  const files = item.metadata?.["files"];
  if (Array.isArray(files)) {
    for (const file of /** @type {unknown[]} */ (files)) {
      if (isRecord(file) && typeof file["file"] === "string")
        found.push(file["file"]);
    }
  }
  for (const key of ["filePath", "path", "file"]) {
    const value = item.input[key];
    if (typeof value === "string") found.push(value);
  }
  return [...new Set(found)];
}

/** @param {ReviewItem} item */
function statusOf(item) {
  if (item.state === "started") return "in_progress";
  if (item.state === "failed") return "failed";
  return itemKind(item) === "shell" && exitCodeOf(item) !== 0
    ? "failed"
    : "completed";
}

/**
 * @typedef {{
 *   status: "completed" | "failed" | "interrupted";
 *   text: string;
 *   error?: string | undefined;
 * }} Outcome
 */

/**
 * Prints the review the way an interactive run does: a header, one block per
 * reviewer tool call and the final message, all on stderr.
 *
 * @param {{
 *   write: (text: string) => void;
 *   color: boolean;
 *   version: string;
 *   directory: string;
 *   stdoutTerminal: boolean;
 *   stderrTerminal: boolean;
 * }} options
 */
export function humanReporter(options) {
  const style = styler(options.color);
  /** @type {Set<string>} */
  const begun = new Set();
  /** @param {string} text */
  const line = (text) => {
    options.write(`${text}\n`);
  };
  /** @param {string} text */
  const message = (text) => {
    line(`${style("opencode", "italic", "magenta")}\n${text}`);
  };
  /** @param {string} text */
  const failure = (text) => {
    line(`${style("ERROR:", "bold", "red")} ${text}`);
  };
  return {
    /**
     * @param {{
     *   model: string;
     *   provider: string;
     *   effort: string;
     *   sessionID: string;
     *   hint: string;
     * }} header
     */
    start(header) {
      line(`OpenCode Review v${options.version}\n--------`);
      for (const [key, value] of [
        ["workdir", options.directory],
        ["model", header.model],
        ["provider", header.provider],
        ["reasoning effort", header.effort],
        ["session id", header.sessionID],
      ])
        line(`${style(`${key ?? ""}:`, "bold")} ${value ?? ""}`);
      line(`--------\n${style("user", "cyan")}\n${header.hint}`);
    },
    turnStarted() {
      return undefined;
    },
    /** @param {ReviewItem} item */
    item(item) {
      if (!begun.has(item.callID)) {
        begun.add(item.callID);
        if (item.state !== "started") this.item(began(item));
      }
      const kind = itemKind(item);
      const duration =
        item.endedAt === undefined
          ? ""
          : ` in ${String(Math.max(0, item.endedAt - item.startedAt))}ms`;
      if (kind === "shell") {
        if (item.state === "started") {
          const { workdir } = item.input;
          const cwd = typeof workdir === "string" ? workdir : options.directory;
          line(
            `${style("exec", "italic", "magenta")}\n${style(commandOf(item), "bold")} in ${cwd}`,
          );
          return;
        }
        const code = exitCodeOf(item);
        line(
          statusOf(item) === "failed"
            ? style(` exited ${String(code ?? 1)}${duration}:`, "red")
            : style(` succeeded${duration}:`, "green"),
        );
        if (item.output !== undefined && item.output.trim() !== "")
          line(item.output);
        return;
      }
      if (kind === "file") {
        if (item.state === "started") line(style("apply patch", "bold"));
        else {
          line(`${style("patch:", "bold")} ${statusOf(item)}`);
          for (const path of pathsOf(item)) line(style(path, "dimmed"));
        }
        return;
      }
      if (item.state === "started") {
        line(
          `${style("mcp:", "bold")} ${style(item.tool, "cyan")} ${style("started", "dimmed")}`,
        );
        return;
      }
      const status = statusOf(item);
      line(
        `${style("mcp:", "bold")} ${style(item.tool, "cyan")} ${style(`(${status})`, "dimmed")}`,
      );
      if (item.error !== undefined) line(style(item.error, "red"));
    },
    /**
     * @param {Outcome} outcome
     * @returns {string | undefined} The text to print on stdout.
     */
    finish(outcome) {
      const reason = outcome.error ?? "The reviewer failed.";
      if (outcome.status === "failed") failure(reason);
      message(outcome.text);
      if (outcome.status === "failed") {
        failure(reason);
        return undefined;
      }
      if (outcome.status === "interrupted") {
        line(style("turn interrupted", "dimmed"));
        return undefined;
      }
      return options.stdoutTerminal && options.stderrTerminal
        ? undefined
        : outcome.text;
    },
  };
}

/**
 * Prints the review as JSON Lines on stdout.
 *
 * @param {(text: string) => void} write
 */
export function jsonReporter(write) {
  let next = 0;
  /** @type {Map<string, string>} */
  const ids = new Map();
  /** @param {unknown} event */
  const emit = (event) => {
    write(`${JSON.stringify(event)}\n`);
  };
  /** @param {ReviewItem} item */
  const idOf = (item) => {
    const known = ids.get(item.callID);
    if (known !== undefined) return known;
    const id = `item_${String(next)}`;
    next += 1;
    ids.set(item.callID, id);
    return id;
  };
  /** @param {ReviewItem} item */
  const detailsOf = (item) => {
    const kind = itemKind(item);
    const status = statusOf(item);
    if (kind === "shell") {
      return {
        type: "command_execution",
        command: commandOf(item),
        aggregated_output: item.output ?? "",
        exit_code: exitCodeOf(item),
        status,
      };
    }
    if (kind === "file") {
      return {
        type: "file_change",
        changes: pathsOf(item).map((path) => ({ path, kind: "update" })),
        status,
      };
    }
    return {
      type: "mcp_tool_call",
      server: "opencode",
      tool: item.tool,
      arguments: item.input,
      result:
        item.state === "completed"
          ? {
              content: [{ type: "text", text: item.output ?? "" }],
              structured_content: null,
            }
          : null,
      error: item.error === undefined ? null : { message: item.error },
      status,
    };
  };
  return {
    /** @param {{ sessionID: string; model: string; provider: string; effort: string; hint: string }} thread */
    start(thread) {
      emit({ type: "thread.started", thread_id: thread.sessionID });
    },
    turnStarted() {
      emit({ type: "turn.started" });
    },
    /** @param {ReviewItem} item */
    item(item) {
      const first = !ids.has(item.callID);
      if (first && item.state !== "started") this.item(began(item));
      const type = item.state === "started" ? "item.started" : "item.completed";
      emit({ type, item: { id: idOf(item), ...detailsOf(item) } });
    },
    /**
     * @param {Outcome} outcome
     * @returns {string | undefined}
     */
    finish(outcome) {
      if (outcome.status === "failed") {
        emit({
          type: "error",
          message: outcome.error ?? "The reviewer failed.",
        });
      }
      emit({
        type: "item.completed",
        item: {
          id: `item_${String(next)}`,
          type: "agent_message",
          text: outcome.text,
        },
      });
      if (outcome.status === "completed") {
        emit({
          type: "turn.completed",
          usage: {
            input_tokens: 0,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        });
      } else if (outcome.status === "failed") {
        emit({
          type: "turn.failed",
          error: { message: outcome.error ?? "The reviewer failed." },
        });
      }
      return undefined;
    },
  };
}
