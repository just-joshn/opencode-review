import { createHash, randomBytes } from "node:crypto";
import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import type {
  RpcHandlers,
  RpcRegistration,
} from "@opencode/plugin/promise/rpc";
import { z } from "zod";
import { targetFromText } from "./arguments.mjs";
import { localBranches, inspectGit, mergeBase, recentCommits } from "./git.js";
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
interface ToolContext {
  readonly agent: string;
  readonly sessionID: string;
  readonly messageID: string;
  readonly id: string;
  readonly signal: AbortSignal;
}
interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
  readonly options: { readonly codemode: false };
  readonly execute: (
    input: unknown,
    context: ToolContext,
  ) => Promise<{ readonly content: string }>;
}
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
type HostEvent =
  | { readonly type: "session.deleted"; readonly data: { sessionID: string } }
  | {
      readonly type: "session.tool.input.started";
      readonly data: { sessionID: string; id: string; name: string };
    }
  | {
      readonly type: "session.tool.success" | "session.tool.failed";
      readonly data: { sessionID: string; id: string };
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
  readonly tool: {
    readonly transform: (
      callback: (editor: { add: (tool: ToolDefinition) => void }) => void,
    ) => Promise<unknown>;
  };
  readonly vcs: {
    readonly get: Call<
      Context["vcs"]["get"],
      { readonly data: { readonly branch: { readonly current?: string } } }
    >;
  };
}

const reviewer = "opencode-review";
const failureFallback = "The reviewer failed.";
const gitTool = "review_git";
const readTools = new Set(["read", "glob", "grep", gitTool]);
const blockedTool =
  /^(?:web(?:fetch|search)|spawn_agent|subagent|multi_agent|task|goal|shell|bash|edit|write)(?:$|[_-])/;
const toolNames = z.array(
  z
    .string()
    .regex(/^[\w-]+_[\w-]+$/)
    .refine((name) => !blockedTool.test(name)),
);
const gitInput = z.object({ args: z.tuple([z.string()], z.string()) });
const json = z.json();
const steeringError =
  "Steer messages aren't supported during /review. Press Ctrl+C now…";
const runningError = "'/review' is unavailable while code review is running.";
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

export async function setup(ctx: Host) {
  const lifecycle = new AbortController();
  const starting = new Set<string>();
  const waiting = new Map<string, Promise<Exited>>();
  const delegates = new Map<string, Started>();
  const ephemeral = new Map<string, Exited>();
  const startFailures = new Map<string, string>();
  const calls = new Map<string, Map<string, string>>();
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
  const extraTools = toolNames
    .optional()
    .safeParse(ctx.options["review_tools"]);
  if (!extraTools.success) {
    throw new Error(
      "review_tools must be an array of exact namespaced tool IDs",
    );
  }
  const enabledTools = new Set([...readTools, ...(extraTools.data ?? [])]);

  async function parentInfo(sessionID: string) {
    const parent = await ctx.session.get({ sessionID });
    if (parent.location.directory !== ctx.location.directory) {
      throw new Error("Use the parent session's location for /review");
    }
    return parent;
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
    calls.delete(run.delegateSessionID);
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
          description: rendered.text,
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
      .finally(() => waiting.delete(run.delegateSessionID));
    waiting.set(run.delegateSessionID, pending);
    return pending;
  }

  function watchInBackground(run: Started) {
    watch(run).catch((error: unknown) => {
      if (!lifecycle.signal.aborted)
        console.error("Could not finish /review:", error);
    });
  }

  async function start(
    input: StartInput,
    signal?: AbortSignal,
  ): Promise<Started> {
    const { sessionID } = input;
    const target = normalizeTarget(input.target);
    if (starting.has(sessionID)) throw new Error(runningError);
    starting.add(sessionID);
    try {
      const active = await readActive(sessionID);
      if (active) {
        watchInBackground(active);
        throw new Error(runningError);
      }
      const parent = await parentInfo(sessionID);
      if ((parent.time.busy ?? 0) > (parent.time.idle ?? 0)) {
        throw new Error(
          "Wait for the current turn to finish before starting /review.",
        );
      }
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
    } finally {
      starting.delete(sessionID);
    }
  }

  await ctx.agent.transform((editor) => {
    editor.update(reviewer, (agent) => {
      agent.description = "Review changes and report actionable findings";
      agent.mode = "subagent";
      agent.hidden = true;
      agent.system = rubric;
      agent.permissions = [
        { action: "*", resource: "*", effect: "deny" },
        ...Array.from(readTools, (action) => ({
          action,
          resource: "*",
          effect: "allow" as const,
        })),
        ...agent.permissions.filter(
          (rule) => rule.action !== "*" || rule.effect !== "allow",
        ),
      ];
    });
  });
  await ctx.tool.transform((editor) => {
    editor.add({
      name: gitTool,
      description:
        'Inspect this repository with read-only Git. Supply Git arguments without the leading git, for example ["diff", "HEAD"]. Supports status, diff, show, log, merge-base, rev-parse, rev-list and ls-files. Use ["rev-parse", "--show-toplevel"] to get the absolute repository path.',
      input: {
        type: "object",
        properties: {
          args: { type: "array", items: { type: "string" }, minItems: 1 },
        },
        required: ["args"],
        additionalProperties: false,
      },
      options: { codemode: false },
      async execute(input, context) {
        if (context.agent !== reviewer)
          throw new Error("This tool is only available during /review");
        const session = await ctx.session.get({ sessionID: context.sessionID });
        if (session.metadata?.["source"] !== reviewer)
          throw new Error("This tool is only available during /review");
        const { args } = gitInput.parse(input);
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: {
            type: "tool",
            messageID: context.messageID,
            id: context.id,
          },
          action: gitTool,
          resources: [args[0]],
          save: [],
        });
        return {
          content: await inspectGit(
            session.location.directory,
            args,
            context.signal,
          ),
        };
      },
    });
  });
  await ctx.session.hook("context", (event) => {
    event.tools = Object.fromEntries(
      Object.entries(event.tools).filter(([name]) =>
        event.agent === reviewer ? enabledTools.has(name) : name !== gitTool,
      ),
    );
  });
  await ctx.permission.hook("evaluate", (event) => {
    if (event.agent !== reviewer && !delegates.has(event.sessionID)) return;
    if (
      event.effect === "ask" ||
      (event.action !== "external_directory" && !enabledTools.has(event.action))
    ) {
      event.effect = "deny";
      event.message = "Code review cannot request approval or use this action.";
    }
  });
  await ctx.session.hook("prompt", async (event) => {
    if (starting.has(event.sessionID)) throw new Error(steeringError);
    const active = await readActive(event.sessionID);
    if (active) {
      watchInBackground(active);
      throw new Error(steeringError);
    }
  });
  const registration = await ctx.rpc.register(Review, {
    async start(input, context) {
      try {
        return await start(input, context.signal);
      } catch (error) {
        return context.error(
          "invalid_request",
          error instanceof Error ? error.message : String(error),
          {},
        );
      }
    },
    async wait({ sessionID, turnID, reviewThreadId }) {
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
      throw new Error("Review not found");
    },
    async cancel({ sessionID, delegateSessionID }) {
      await parentInfo(sessionID);
      const run = await readActive(sessionID);
      if (
        !run ||
        starting.has(sessionID) ||
        (delegateSessionID !== undefined &&
          delegateSessionID !== "" &&
          delegateSessionID !== run.delegateSessionID)
      ) {
        return { interrupted: false };
      }
      const result = await ctx.session.interrupt({
        sessionID: run.delegateSessionID,
        resume: false,
      });
      await watch(run);
      return result;
    },
    async status({ sessionID }) {
      await parentInfo(sessionID);
      const active = await readActive(sessionID);
      if (active && !starting.has(sessionID)) watchInBackground(active);
      const latest = await readLatest(sessionID);
      return { active: active ?? null, latest: latest ?? null };
    },
    async targets({ sessionID, kind }, { signal }) {
      const location =
        sessionID === undefined || sessionID === ""
          ? ctx.location
          : (await parentInfo(sessionID)).location;
      if (kind === "commit") {
        return {
          currentBranch: null,
          branches: [],
          commits: await recentCommits(location.directory, signal),
        };
      }
      const info = await ctx.vcs.get({ location }, { signal });
      return {
        currentBranch: info.data.branch.current ?? null,
        branches: await localBranches(location.directory, signal),
        commits: [],
      };
    },
  });
  (async () => {
    for await (const event of ctx.event.subscribe({
      types: [
        "session.tool.input.started",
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
      const tools =
        calls.get(run.delegateSessionID) ?? new Map<string, string>();
      calls.set(run.delegateSessionID, tools);
      if (event.type === "session.tool.input.started")
        tools.set(event.data.id, event.data.name);
      const tool = tools.get(event.data.id);
      if (tool === undefined || tool === "") continue;
      const state =
        event.type === "session.tool.input.started"
          ? "started"
          : event.type === "session.tool.success"
            ? "completed"
            : "failed";
      if (state !== "started") tools.delete(event.data.id);
      await registration.events.emit("activity", {
        sessionID: run.sessionID,
        turnID: run.turn.id,
        tool,
        state,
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
      async execute({ sessionID, prompt, delivery }) {
        if (!prompt.text.trim()) {
          await parentInfo(sessionID);
          if (
            starting.has(sessionID) ||
            (await readActive(sessionID)) !== undefined
          )
            throw new Error(runningError);
          await registration.events.emit("pick", { sessionID });
          return;
        }
        const target = targetFromText(prompt.text);
        if (delivery === "queue")
          await ctx.session.wait({ sessionID }, { signal: lifecycle.signal });
        const run = await start({ sessionID, target });
        await watch(run);
      },
    });
  });
  return () => {
    lifecycle.abort();
  };
}

export default Plugin.define({ id: reviewer, setup });
