import { createHash, randomBytes } from "node:crypto";
import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import type {
  RpcHandlers,
  RpcRegistration,
} from "@opencode/plugin/promise/rpc";
import { z } from "zod";
import { targetFromText } from "./arguments.mjs";
import {
  currentBranch,
  localBranches,
  mergeBase,
  recentCommits,
} from "./git.js";
import {
  formatExit,
  normalizeTarget,
  parseOutput,
  rubric,
  targetHint,
  targetPrompt,
} from "./review.js";
import {
  exited,
  Review,
  started,
  type Exited,
  type ReviewItem,
  type Started,
  type StartInput,
} from "./rpc.js";

type Call<Method extends (...args: never[]) => Promise<unknown>, Shape> = (
  ...args: Parameters<Method>
) => Promise<Shape>;
type Info<Method extends (...args: never[]) => Promise<unknown>> = Awaited<
  ReturnType<Method>
>;
type SessionApi = Context["session"];
type AgentInfo = Info<Context["agent"]["get"]>["data"];
type ModelInfo = Info<Context["model"]["list"]>["data"][number];
type SessionInfo = Info<SessionApi["get"]>;
type ParentSession = Pick<
  SessionInfo,
  | "agent"
  | "location"
  | "metadata"
  | "model"
  | "outcome"
  | "permissions"
  | "time"
>;
type ContextMessage =
  | {
      readonly type: "assistant";
      readonly finish?:
        | "stop"
        | "length"
        | "tool-calls"
        | "content-filter"
        | "error"
        | "unknown"
        | undefined;
      readonly content: readonly (
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "reasoning" | "tool" }
      )[];
    }
  | {
      readonly type: "synthetic";
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    }
  | {
      readonly type: "idle";
      readonly outcome: "succeeded" | "failed" | "interrupted";
      readonly error?: { readonly message: string } | undefined;
    }
  | {
      readonly type:
        | "agent-switched"
        | "model-switched"
        | "location-switched"
        | "user"
        | "system"
        | "skill"
        | "shell"
        | "compaction";
    };
interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}
interface PermissionEvent {
  readonly sessionID: string;
  readonly agent?: string | undefined;
  readonly action: string;
  effect: "allow" | "deny" | "ask";
  message?: string | undefined;
}
interface ContextEvent {
  readonly agent: string;
  tools: Record<string, { description: string; input: unknown }>;
}
interface PromptEvent {
  readonly sessionID: string;
}
interface CommandInput {
  readonly sessionID: string;
  readonly prompt: { readonly text: string };
  readonly delivery: "steer" | "queue";
}
interface ToolOutcome {
  readonly sessionID: string;
  readonly id: string;
  readonly content?:
    | readonly { readonly type: string; readonly text?: string | undefined }[]
    | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}
type HostEvent =
  | { readonly type: "session.deleted"; readonly data: { sessionID: string } }
  | {
      readonly type: "session.tool.input.started";
      readonly data: { sessionID: string; id: string; name: string };
    }
  | {
      readonly type: "session.tool.called";
      readonly data: {
        sessionID: string;
        id: string;
        input: Readonly<Record<string, unknown>>;
      };
    }
  | { readonly type: "session.tool.success"; readonly data: ToolOutcome }
  | {
      readonly type: "session.tool.failed";
      readonly data: ToolOutcome & { readonly error: { message: string } };
    };
/** The part of the OpenCode plugin context that this plugin uses. */
export interface Host {
  readonly location: { readonly directory: string };
  readonly options: Context["options"];
  readonly agent: {
    readonly get: Call<
      Context["agent"]["get"],
      { readonly data: Pick<AgentInfo, "permissions"> }
    >;
    readonly list: Call<
      Context["agent"]["list"],
      {
        readonly data: readonly Pick<
          AgentInfo,
          "hidden" | "mode" | "permissions"
        >[];
      }
    >;
    readonly transform: (
      callback: (editor: {
        update: (
          id: string,
          update: (agent: {
            description?: string | undefined;
            mode: "subagent" | "primary" | "all";
            hidden: boolean;
            system?: string | undefined;
            permissions: PermissionRule[];
          }) => void,
        ) => void;
      }) => void,
    ) => Promise<unknown>;
  };
  readonly command: {
    readonly transform: (
      callback: (editor: {
        add: (command: {
          readonly name: string;
          readonly description: string;
          readonly execute: (input: CommandInput) => Promise<void>;
        }) => void;
      }) => void,
    ) => Promise<unknown>;
  };
  readonly event: {
    readonly subscribe: (options: {
      readonly types: readonly [
        "session.tool.input.started",
        "session.tool.called",
        "session.tool.success",
        "session.tool.failed",
        "session.deleted",
      ];
      readonly signal: AbortSignal;
    }) => AsyncIterable<HostEvent>;
  };
  readonly model: {
    readonly list: Call<
      Context["model"]["list"],
      {
        readonly data: readonly (Pick<
          ModelInfo,
          "enabled" | "id" | "providerID"
        > & { readonly variants: readonly { readonly id: string }[] })[];
      }
    >;
  };
  readonly permission: {
    readonly assert: Context["permission"]["assert"];
    readonly hook: (
      name: "evaluate",
      callback: (event: PermissionEvent) => void,
    ) => Promise<unknown>;
  };
  readonly rpc: {
    readonly register: (
      definition: typeof Review,
      handlers: RpcHandlers<typeof Review>,
    ) => Promise<Pick<RpcRegistration<typeof Review>, "events">>;
  };
  readonly session: {
    readonly get: Call<SessionApi["get"], ParentSession & { id: string }>;
    readonly create: Call<SessionApi["create"], { readonly id: string }>;
    readonly update: SessionApi["update"];
    readonly remove: SessionApi["remove"];
    readonly prompt: Call<SessionApi["prompt"], unknown>;
    readonly synthetic: Call<SessionApi["synthetic"], { readonly id: string }>;
    readonly interrupt: SessionApi["interrupt"];
    readonly wait: SessionApi["wait"];
    readonly context: Call<SessionApi["context"], readonly ContextMessage[]>;
    readonly instructions: {
      readonly entry: Pick<SessionApi["instructions"]["entry"], "list" | "put">;
    };
    readonly hook: {
      (
        name: "context",
        callback: (event: ContextEvent) => void,
      ): Promise<unknown>;
      (
        name: "prompt",
        callback: (event: PromptEvent) => Promise<void>,
      ): Promise<unknown>;
    };
  };
  readonly storage: Context["storage"];
}

const reviewer = "opencode-review";
const failureFallback = "The reviewer failed.";
const excludedTools = new Set([
  "websearch",
  "webfetch",
  "subagent",
  "todowrite",
  "question",
  "opencode_session_interrupt",
]);
const shellRejection = "approval policy is Never; reject command";
const mcpRejection =
  "MCP tool call requires approval, but approval policy is never";
const patchRejection =
  "patch rejected: writing outside of the project; rejected by user approval settings";
const builtinActions = new Set([
  "shell",
  "read",
  "glob",
  "grep",
  "skill",
  "external_directory",
]);
const editActions = new Set(["edit"]);
const exclusionRules = Array.from(excludedTools, (action) => ({
  action,
  resource: "*",
  effect: "deny" as const,
}));
function rejection(action: string) {
  if (builtinActions.has(action)) return shellRejection;
  if (editActions.has(action)) return patchRejection;
  return mcpRejection;
}
const json = z.json();
const steerNotice =
  "Steer messages aren't supported during /review. Press Ctrl+C now to cancel the review.";
const startedBanner = (hint: string) => `>> Code review started: ${hint} <<`;
const finishedBanner = "<< Code review finished >>";
const disabledError = "'/review' is disabled while a task is in progress.";
const activeKey = (sessionID: string) => `active/${sessionID}`;
const latestKey = (sessionID: string) => `latest/${sessionID}`;
const exitKey = (id: string) => `exit/${id}`;
const messageID = () =>
  `msg_${Date.now().toString(16).padStart(12, "0")}${randomBytes(7).toString("hex")}`;
const handoffID = (turnID: string) => {
  const hash = createHash("sha256").update(turnID).digest("hex");
  return `msg_${turnID.slice(4, 16)}${hash.slice(0, 14)}`;
};
const isMissingSession = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "Session.NotFoundError";

class RequestError extends Error {}

interface RunLog {
  readonly items: ReviewItem[];
  readonly current: Map<string, ReviewItem>;
  readonly names: Map<string, string>;
  readonly wake: Set<() => void>;
  last: number;
  done: boolean;
}

const maxLogItems = 1000;
const logRetentionMs = 600_000;
const pollLimitMs = 20_000;

function outputText(outcome: ToolOutcome) {
  const parts = (outcome.content ?? []).flatMap((part) =>
    part.type === "text" && part.text !== undefined ? [part.text] : [],
  );
  return parts.length === 0 ? undefined : parts.join("\n");
}

export async function setup(ctx: Host) {
  const lifecycle = new AbortController();
  const starting = new Map<string, number>();
  const waiting = new Map<string, Promise<Exited>>();
  const delegates = new Map<string, Started>();
  const ephemeral = new Map<string, Exited>();
  const startFailures = new Map<string, string>();
  const logs = new Map<string, RunLog>();
  const chains = new Map<string, Promise<void>>();
  const configuredModel: unknown = ctx.options["review_model"];
  const [, providerID, id, explicitVariant] =
    typeof configuredModel === "string"
      ? (/^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(configuredModel) ?? [])
      : [];
  if (
    configuredModel !== undefined &&
    (providerID === undefined || id === undefined)
  ) {
    throw new Error(
      "review_model must use provider/model or provider/model#variant",
    );
  }
  async function parentInfo(sessionID: string) {
    const parent = await ctx.session
      .get({ sessionID })
      .catch((error: unknown) => {
        if (isMissingSession(error))
          throw new RequestError(`session not found: ${sessionID}`);
        throw error;
      });
    if (parent.location.directory !== ctx.location.directory) {
      throw new RequestError("Use the parent session's location for /review");
    }
    return parent;
  }

  function logFor(run: Started) {
    const existing = logs.get(run.turn.id);
    if (existing) return existing;
    const log: RunLog = {
      items: [],
      current: new Map(),
      names: new Map(),
      wake: new Set(),
      last: 0,
      done: false,
    };
    logs.set(run.turn.id, log);
    return log;
  }

  function notify(log: RunLog) {
    const waiters = [...log.wake];
    log.wake.clear();
    for (const wake of waiters) wake();
  }

  function record(log: RunLog, item: Omit<ReviewItem, "seq">) {
    log.last += 1;
    const next = { ...item, seq: log.last };
    log.items.push(next);
    if (log.items.length > maxLogItems)
      log.items.splice(0, log.items.length - maxLogItems);
    notify(log);
    return next;
  }

  function closeLog(run: Started) {
    const log = logFor(run);
    log.done = true;
    notify(log);
    setTimeout(() => logs.delete(run.turn.id), logRetentionMs).unref();
  }

  async function selectedModel(
    parent: Awaited<ReturnType<typeof parentInfo>>,
    selection: StartInput["model"],
  ) {
    const inherited = selection ?? parent.model;
    if (providerID === undefined || id === undefined) {
      if (inherited === undefined) return inherited;
      return {
        providerID: inherited.providerID,
        id: inherited.id,
        ...(inherited.variant === undefined
          ? {}
          : { variant: inherited.variant }),
      };
    }
    const { data } = await ctx.model.list({
      location: parent.location,
      types: ["chat"],
    });
    const info = data.find(
      (entry) =>
        entry.providerID === providerID && entry.id === id && entry.enabled,
    );
    if (!info)
      throw new Error(`Review model is unavailable: ${providerID}/${id}`);
    const variants = info.variants.map(({ id }) => id);
    if (explicitVariant !== undefined && !variants.includes(explicitVariant)) {
      throw new Error(
        `Review model variant is unavailable: ${providerID}/${id}#${explicitVariant}`,
      );
    }
    const variant =
      explicitVariant ??
      (inherited?.variant !== undefined &&
      inherited.variant !== "" &&
      !variants.includes(inherited.variant)
        ? variants[Math.floor((variants.length - 1) / 2)]
        : inherited?.variant);
    return { providerID, id, ...(variant === undefined ? {} : { variant }) };
  }

  async function parentAgent(parent: Awaited<ReturnType<typeof parentInfo>>) {
    if (parent.agent !== undefined && parent.agent !== "") {
      return (await ctx.agent.get({ agentID: parent.agent })).data;
    }
    const location = { directory: parent.location.directory };
    const [selected] = (await ctx.agent.list({ location })).data;
    return selected?.mode !== "subagent" && selected?.hidden === false
      ? selected
      : undefined;
  }

  function withNativeIds(value: unknown) {
    if (
      value === null ||
      typeof value !== "object" ||
      !("sessionID" in value) ||
      !("turn" in value)
    )
      return value;
    if (!("reviewThreadId" in value) || "delegateSessionID" in value)
      return value;
    return {
      ...value,
      reviewThreadId: value.sessionID,
      delegateSessionID: value.reviewThreadId,
    };
  }

  function asStarted(run: unknown) {
    if (run === null || typeof run !== "object" || !("turn" in run))
      return undefined;
    const { turn } = run;
    if (turn === null || typeof turn !== "object") return undefined;
    const parsed = started.safeParse({
      ...run,
      turn: { ...turn, status: "inProgress" },
    });
    return parsed.data;
  }

  function asExited(value: unknown) {
    const parsed = exited.safeParse(value);
    if (parsed.success) return parsed.data;
    const legacy = withNativeIds(value);
    const run = asStarted(legacy);
    if (
      !run ||
      legacy === null ||
      typeof legacy !== "object" ||
      !("text" in legacy)
    )
      return undefined;
    const output = "review_output" in legacy ? legacy.review_output : null;
    const candidate = {
      ...run,
      review_output: output,
      review: output === null ? formatExit(null).review : legacy.text,
      text: legacy.text,
      turn: {
        id: run.turn.id,
        status: output === null ? "interrupted" : "completed",
      },
    };
    return (
      exited.safeParse(candidate).data ??
      exited.safeParse({ ...candidate, review_output: null }).data
    );
  }

  async function readActive(sessionID: string) {
    return asStarted(
      withNativeIds(await ctx.storage.get(activeKey(sessionID))),
    );
  }

  async function release(run: Started) {
    delegates.delete(run.delegateSessionID);
    if ((await readActive(run.sessionID))?.turn.id === run.turn.id) {
      await ctx.storage.remove(activeKey(run.sessionID));
    }
  }

  async function readLatest(sessionID: string) {
    const transient = ephemeral.get(sessionID);
    if (transient) return transient;
    const stored = asExited(await ctx.storage.get(latestKey(sessionID)));
    if (stored) return stored;
    for (const message of (
      await ctx.session.context({ sessionID })
    ).toReversed()) {
      if (
        message.type !== "synthetic" ||
        message.metadata?.["source"] !== reviewer
      )
        continue;
      const report = asExited(message.metadata["review"]);
      if (report) return { ...report, sessionID, reviewThreadId: sessionID };
    }
    return undefined;
  }

  async function finish(run: Started): Promise<Exited> {
    const child = { sessionID: run.delegateSessionID };
    const signal = lifecycle.signal;
    const options = { signal };
    const startFailure = startFailures.get(run.delegateSessionID);
    startFailures.delete(run.delegateSessionID);
    const outcome =
      startFailure === undefined
        ? await ctx.session
            .wait(child, options)
            .then(async () => (await ctx.session.get(child, options)).outcome)
            .catch((error: unknown) => {
              if (!isMissingSession(error)) throw error;
              return "interrupted" as const;
            })
        : "interrupted";
    const messages =
      outcome === "succeeded" || outcome === "failed"
        ? await ctx.session.context(child, { signal })
        : [];
    let raw: string | null = null;
    let failure: string | undefined = startFailure;
    if (outcome === "succeeded") {
      for (const message of messages.toReversed()) {
        if (
          message.type !== "assistant" ||
          !message.finish ||
          message.finish === "tool-calls"
        )
          continue;
        const parts = message.content.filter((part) => part.type === "text");
        if (parts.length) {
          raw = parts.map((part) => part.text).join("");
          break;
        }
      }
    }
    if (outcome === "failed") {
      const idle = messages.findLast((message) => message.type === "idle");
      failure = idle?.error?.message ?? failureFallback;
    }
    const output = raw === null ? null : parseOutput(raw);
    const status =
      outcome === "succeeded"
        ? "completed"
        : outcome === "failed"
          ? "failed"
          : "interrupted";
    const rendered = formatExit(output);
    const report: Exited = {
      ...run,
      turn: { id: run.turn.id, status },
      review_output: output,
      review: rendered.review,
      text: rendered.text,
      ...(failure === undefined ? {} : { error: failure }),
    };
    if (run.ephemeral === true || startFailure !== undefined) {
      await ctx.session.remove(child).catch((error: unknown) => {
        if (!isMissingSession(error)) throw error;
      });
    }
    if (run.ephemeral === true) {
      ephemeral.set(run.sessionID, report);
    } else {
      const persisted = json.parse(report);
      const handoff = await ctx.session
        .synthetic({
          id: handoffID(run.turn.id),
          sessionID: run.sessionID,
          text: rendered.context,
          description: `${startedBanner(run.user_facing_hint)}\n\n${finishedBanner}\n\n${rendered.text}`,
          metadata: { source: reviewer, review: persisted },
          delivery: "steer",
          resume: false,
        })
        .catch((error: unknown) => {
          if (!isMissingSession(error)) throw error;
        });
      if (handoff) {
        await ctx.storage.set(exitKey(run.turn.id), persisted);
        await ctx.storage.set(exitKey(run.delegateSessionID), persisted);
        await ctx.storage.set(latestKey(run.sessionID), persisted);
      }
    }
    await release(run);
    await registration.events.emit("exited", report);
    return report;
  }

  function watch(run: Started) {
    const existing = waiting.get(run.delegateSessionID);
    if (existing) return existing;
    delegates.set(run.delegateSessionID, run);
    const pending = finish(run)
      .catch(async (error: unknown) => {
        if (!lifecycle.signal.aborted) await release(run);
        throw error;
      })
      .finally(() => {
        waiting.delete(run.delegateSessionID);
        closeLog(run);
      });
    waiting.set(run.delegateSessionID, pending);
    return pending;
  }

  function watchInBackground(run: Started) {
    watch(run).catch((error: unknown) => {
      if (!lifecycle.signal.aborted)
        console.error("Could not finish /review:", error);
    });
  }

  async function cancelReview(run: Started) {
    await ctx.session
      .interrupt({ sessionID: run.delegateSessionID, resume: false })
      .catch((error: unknown) => {
        if (!isMissingSession(error)) throw error;
      });
    await watch(run);
  }

  async function replaceWork(sessionID: string, signal?: AbortSignal) {
    const active = await readActive(sessionID);
    if (active) await cancelReview(active);
    const parent = await parentInfo(sessionID);
    if ((parent.time.busy ?? 0) > (parent.time.idle ?? 0)) {
      await ctx.session.interrupt({ sessionID, resume: false });
      await ctx.session.wait({ sessionID }, signal ? { signal } : undefined);
    }
  }

  function start(input: StartInput, signal?: AbortSignal): Promise<Started> {
    const { sessionID } = input;
    starting.set(sessionID, (starting.get(sessionID) ?? 0) + 1);
    const turn = (chains.get(sessionID) ?? Promise.resolve())
      .then(() => admit(input, signal))
      .finally(() => {
        const left = (starting.get(sessionID) ?? 1) - 1;
        if (left > 0) starting.set(sessionID, left);
        else starting.delete(sessionID);
      });
    const settled: Promise<void> = turn
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (chains.get(sessionID) === settled) chains.delete(sessionID);
      });
    chains.set(sessionID, settled);
    return turn;
  }

  async function admit(
    input: StartInput,
    signal?: AbortSignal,
  ): Promise<Started> {
    const { sessionID } = input;
    const target = (() => {
      try {
        return normalizeTarget(input.target);
      } catch (error) {
        throw new RequestError(
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
    await replaceWork(sessionID, signal);
    const parent = await parentInfo(sessionID);
    const sha =
      target.type === "baseBranch"
        ? await mergeBase(parent.location.directory, target.branch, signal)
        : undefined;
    const label = input.user_facing_hint ?? targetHint(target);
    const [model, instructions, agent] = await Promise.all([
      selectedModel(parent, input.model),
      ctx.session.instructions.entry.list({ sessionID }),
      parentAgent(parent),
    ]);
    signal?.throwIfAborted();
    ephemeral.delete(sessionID);
    const child = await ctx.session.create({
      title: `Code review: ${label}`,
      location: parent.location,
      agent: reviewer,
      model,
      permissions: [
        ...(agent?.permissions ?? []),
        ...(parent.permissions ?? []),
        ...exclusionRules,
      ],
      metadata: { source: reviewer, reviewParentID: sessionID },
    });
    const run: Started = {
      sessionID,
      turn: { id: messageID(), status: "inProgress" },
      reviewThreadId: sessionID,
      delegateSessionID: child.id,
      target,
      user_facing_hint: label,
      directory: parent.location.directory,
      ...(input.ephemeral === true ? { ephemeral: true } : {}),
    };
    try {
      await ctx.session.update({ sessionID: child.id, archived: true });
      for (const entry of instructions) {
        await ctx.session.instructions.entry.put({
          sessionID: child.id,
          ...entry,
        });
      }
      await ctx.storage.set(activeKey(sessionID), json.parse(run));
      delegates.set(child.id, run);
    } catch (error) {
      await release(run);
      await ctx.session.remove({ sessionID: child.id });
      throw error;
    }
    try {
      await ctx.session.prompt({
        sessionID: child.id,
        id: run.turn.id,
        text: targetPrompt(target, sha),
      });
    } catch (error) {
      startFailures.set(
        child.id,
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      await registration.events.emit("entered", run);
    } finally {
      watchInBackground(run);
    }
    return run;
  }

  await ctx.agent.transform((editor) => {
    editor.update(reviewer, (agent) => {
      agent.description = "Review changes and report actionable findings";
      agent.mode = "subagent";
      agent.hidden = true;
      agent.system = rubric;
    });
  });
  await ctx.session.hook("context", (event) => {
    if (event.agent !== reviewer) return;
    event.tools = Object.fromEntries(
      Object.entries(event.tools).filter(([name]) => !excludedTools.has(name)),
    );
  });
  await ctx.permission.hook("evaluate", (event) => {
    if (event.agent !== reviewer && !delegates.has(event.sessionID)) return;
    if (excludedTools.has(event.action)) {
      event.effect = "deny";
      event.message = `${event.action} is not available during /review`;
    } else if (event.effect === "ask") {
      event.effect = "deny";
      event.message = rejection(event.action);
    }
  });
  async function settleReview(sessionID: string) {
    for (;;) {
      const queued = chains.get(sessionID);
      if (queued) {
        await queued;
        continue;
      }
      const active = await readActive(sessionID);
      if (!active || lifecycle.signal.aborted) return;
      await watch(active).catch(() => undefined);
      if ((await readActive(sessionID))?.turn.id === active.turn.id) return;
    }
  }

  await ctx.session.hook("prompt", async (event) => {
    const { sessionID } = event;
    if (!starting.has(sessionID) && !(await readActive(sessionID))) return;
    await registration.events.emit("queued", {
      sessionID,
      message: steerNotice,
    });
    await settleReview(sessionID);
  });

  async function waitForReview(
    sessionID: string,
    turnID: string | undefined,
    reviewThreadId: string | undefined,
  ) {
    await parentInfo(sessionID);
    const id =
      turnID ??
      (reviewThreadId !== sessionID ? reviewThreadId : undefined) ??
      "";
    const transient = ephemeral.get(sessionID);
    if (
      transient &&
      (id === "" ||
        transient.turn.id === id ||
        transient.delegateSessionID === id)
    )
      return transient;
    const exit =
      id === "" ? undefined : asExited(await ctx.storage.get(exitKey(id)));
    if (exit?.sessionID === sessionID) return exit;
    const run = await readActive(sessionID);
    if (
      run &&
      (id === "" || run.turn.id === id || run.delegateSessionID === id) &&
      !starting.has(sessionID)
    ) {
      return watch(run);
    }
    const latest = await readLatest(sessionID);
    if (latest && (id === "" || latest.turn.id === id)) return latest;
    throw new RequestError("Review not found");
  }

  async function pollProgress(
    sessionID: string,
    turnID: string,
    after: number,
    signal: AbortSignal,
  ) {
    await parentInfo(sessionID);
    const active = await readActive(sessionID);
    const log =
      logs.get(turnID) ??
      (active?.turn.id === turnID ? logFor(active) : undefined);
    if (!log) {
      const finished =
        ephemeral.get(sessionID)?.turn.id === turnID ||
        asExited(await ctx.storage.get(exitKey(turnID)))?.sessionID ===
          sessionID;
      if (!finished) throw new RequestError("Review not found");
      return { events: [], cursor: after, done: true };
    }
    const deadline = Date.now() + pollLimitMs;
    while (
      !log.items.some((item) => item.seq > after) &&
      !log.done &&
      !signal.aborted &&
      Date.now() < deadline
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          log.wake.delete(wake);
          resolve();
        };
        log.wake.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
    return {
      events: log.items.filter((item) => item.seq > after),
      cursor: Math.max(after, log.last),
      done: log.done,
    };
  }

  async function invalidRequest<Value, Failure>(
    fail: (message: string) => Failure,
    run: () => Promise<Value>,
  ) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof RequestError) return fail(error.message);
      throw error;
    }
  }

  const registration = await ctx.rpc.register(Review, {
    async start(input, context) {
      try {
        const run = await start(input, context.signal);
        return {
          ...run,
          turn: {
            ...run.turn,
            items: [
              {
                type: "userMessage" as const,
                id: run.turn.id,
                content: [
                  { type: "text" as const, text: run.user_facing_hint },
                ],
              },
            ],
          },
        };
      } catch (error) {
        if (error instanceof RequestError)
          return context.error("invalid_request", error.message, {});
        return context.error(
          "internal",
          `failed to start review: ${error instanceof Error ? error.message : String(error)}`,
          {},
        );
      }
    },
    wait: ({ sessionID, turnID, reviewThreadId }, context) =>
      invalidRequest(
        (message) => context.error("invalid_request", message, {}),
        () => waitForReview(sessionID, turnID, reviewThreadId),
      ),
    cancel: ({ sessionID, delegateSessionID }, context) =>
      invalidRequest(
        (message) => context.error("invalid_request", message, {}),
        async () => {
          await parentInfo(sessionID);
          const run = await readActive(sessionID);
          if (!run || starting.has(sessionID))
            throw new RequestError("no active turn to interrupt");
          if (
            delegateSessionID !== undefined &&
            delegateSessionID !== "" &&
            delegateSessionID !== run.delegateSessionID
          ) {
            throw new RequestError(
              `expected active turn id ${run.delegateSessionID} but found ${delegateSessionID}`,
            );
          }
          await cancelReview(run);
          return { interrupted: true };
        },
      ),
    status: ({ sessionID }, context) =>
      invalidRequest(
        (message) => context.error("invalid_request", message, {}),
        async () => {
          await parentInfo(sessionID);
          const active = await readActive(sessionID);
          if (active && !starting.has(sessionID)) watchInBackground(active);
          const latest = await readLatest(sessionID);
          return { active: active ?? null, latest: latest ?? null };
        },
      ),
    targets: ({ sessionID, kind }, context) =>
      invalidRequest(
        (message) => context.error("invalid_request", message, {}),
        async () => {
          const location =
            sessionID === undefined || sessionID === ""
              ? ctx.location
              : (await parentInfo(sessionID)).location;
          if (kind === "commit") {
            return {
              currentBranch: null,
              branches: [],
              commits: await recentCommits(location.directory, context.signal),
            };
          }
          return {
            currentBranch:
              (await currentBranch(location.directory, context.signal)) ?? null,
            branches: await localBranches(location.directory, context.signal),
            commits: [],
          };
        },
      ),
    progress: ({ sessionID, turnID, after }, context) =>
      invalidRequest(
        (message) => context.error("invalid_request", message, {}),
        () => pollProgress(sessionID, turnID, after ?? 0, context.signal),
      ),
  });
  (async () => {
    for await (const event of ctx.event.subscribe({
      types: [
        "session.tool.input.started",
        "session.tool.called",
        "session.tool.success",
        "session.tool.failed",
        "session.deleted",
      ],
      signal: lifecycle.signal,
    })) {
      if (event.type === "session.deleted") {
        ephemeral.delete(event.data.sessionID);
        continue;
      }
      const run = delegates.get(event.data.sessionID);
      if (!run) continue;
      const log = logFor(run);
      const callID = event.data.id;
      if (event.type === "session.tool.input.started") {
        log.names.set(callID, event.data.name);
        continue;
      }
      const previous = log.current.get(callID);
      const tool = previous?.tool ?? log.names.get(callID);
      if (tool === undefined || tool === "") continue;
      const now = Date.now();
      const base = {
        callID,
        tool,
        startedAt: previous?.startedAt ?? now,
        input: previous?.input ?? {},
      };
      let item: ReviewItem;
      if (event.type === "session.tool.called") {
        item = record(log, {
          ...base,
          state: "started",
          input: event.data.input,
        });
        log.current.set(callID, item);
      } else {
        const output = outputText(event.data);
        const metadata = event.data.metadata;
        item = record(log, {
          ...base,
          state: event.type === "session.tool.success" ? "completed" : "failed",
          endedAt: now,
          ...(output === undefined ? {} : { output }),
          ...(event.type === "session.tool.failed"
            ? { error: event.data.error.message }
            : {}),
          ...(metadata === undefined ? {} : { metadata: { ...metadata } }),
        });
        log.current.delete(callID);
        log.names.delete(callID);
      }
      await registration.events.emit("activity", {
        sessionID: run.sessionID,
        turnID: run.turn.id,
        callID,
        tool,
        state: item.state,
        input: item.input,
      });
    }
  })().catch((error: unknown) => {
    if (!lifecycle.signal.aborted)
      console.error("Could not observe review tool activity:", error);
  });
  (async () => {
    let after: string | undefined;
    do {
      const page = await ctx.storage.scan({
        prefix: "active/",
        ...(after === undefined ? {} : { after }),
        limit: 100,
      });
      for (const { value } of page.entries) {
        const run = asStarted(withNativeIds(value));
        if (
          run?.directory === ctx.location.directory &&
          !starting.has(run.sessionID)
        )
          watchInBackground(run);
      }
      after = page.next;
    } while (after !== undefined && after !== "" && !lifecycle.signal.aborted);
  })().catch((error: unknown) => {
    if (!lifecycle.signal.aborted)
      console.error("Could not recover active reviews:", error);
  });
  await ctx.command.transform((editor) => {
    editor.add({
      name: "review",
      description: "review my current changes and find issues",
      async execute({ sessionID, prompt }) {
        const parent = await parentInfo(sessionID);
        const active = await readActive(sessionID);
        if (active) watchInBackground(active);
        if (
          active ||
          starting.has(sessionID) ||
          (parent.time.busy ?? 0) > (parent.time.idle ?? 0)
        )
          throw new Error(disabledError);
        if (!prompt.text.trim()) {
          await registration.events.emit("pick", { sessionID });
          return;
        }
        const run = await start({
          sessionID,
          target: targetFromText(prompt.text),
        });
        await watch(run);
      },
    });
  });
  return () => {
    lifecycle.abort();
  };
}

export default Plugin.define({ id: reviewer, setup });
