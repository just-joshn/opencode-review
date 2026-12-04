import type { Host } from "../src/server.js";

type Json = Parameters<Host["storage"]["set"]>[1];
type Message = Awaited<ReturnType<Host["session"]["context"]>>[number];
type SessionInfo = Awaited<ReturnType<Host["session"]["get"]>>;
type CreateInput = NonNullable<Parameters<Host["session"]["create"]>[0]>;
type SyntheticInput = Parameters<Host["session"]["synthetic"]>[0];
type PromptInput = Parameters<Host["session"]["prompt"]>[0];
type Registration = Awaited<ReturnType<Host["rpc"]["register"]>>;
type Handlers = Parameters<Host["rpc"]["register"]>[1];
type HostEvent =
  ReturnType<Host["event"]["subscribe"]> extends AsyncIterable<infer Event>
    ? Event
    : never;
type Command = Parameters<
  Parameters<Parameters<Host["command"]["transform"]>[0]>[0]["add"]
>[0];
type PermissionEvent = Parameters<Parameters<Host["permission"]["hook"]>[1]>[0];
type ContextEvent = Parameters<Parameters<ContextHook>[1]>[0];
type PromptEvent = Parameters<Parameters<PromptHook>[1]>[0];
type ContextHook = (
  name: "context",
  callback: (event: {
    readonly agent: string;
    tools: Record<string, { description: string; input: unknown }>;
  }) => void,
) => Promise<unknown>;
type PromptHook = (
  name: "prompt",
  callback: (event: { readonly sessionID: string }) => Promise<void>,
) => Promise<unknown>;
type Rule = SessionInfo["permissions"];
type InstructionValue = Awaited<
  ReturnType<Host["session"]["instructions"]["entry"]["list"]>
>[number]["value"];
interface HookCallbacks {
  context: Parameters<ContextHook>[1];
  prompt: Parameters<PromptHook>[1];
}

export interface FakeSession {
  id: string;
  directory: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  permissions?: NonNullable<Rule>;
  metadata?: NonNullable<SessionInfo["metadata"]>;
  busy?: number;
  idle?: number;
  outcome?: "succeeded" | "failed" | "interrupted";
  messages: Message[];
  settled: boolean;
  archived: boolean;
  instructions: Map<string, InstructionValue>;
  waiters: { resolve: () => void; reject: (reason: unknown) => void }[];
}

export class RpcFailure extends Error {
  constructor(
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

class Feed {
  private readonly queue: HostEvent[] = [];
  private wake: (() => void) | undefined;

  push(event: HostEvent) {
    this.queue.push(event);
    this.wake?.();
  }

  async *iterate(signal: AbortSignal) {
    while (!signal.aborted) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        signal.addEventListener("abort", () => {
          resolve();
        });
      });
    }
  }
}

export interface FakeOptions {
  directory: string;
  options?: Record<string, unknown>;
  models?: Awaited<ReturnType<Host["model"]["list"]>>["data"];
  vcsBranch?: string;
  existingAgents?: Map<string, { permissions: PermissionRuleList }>;
}
type PermissionRuleList = {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}[];

const missing = () =>
  Object.assign(new Error("Session not found"), {
    _tag: "Session.NotFoundError",
  });

export function fakeServerHost(config: FakeOptions) {
  const sessions = new Map<string, FakeSession>();
  const storage = new Map<string, Json>();
  const feed = new Feed();
  const emitted: { name: string; data: unknown }[] = [];
  const created: CreateInput[] = [];
  const prompts: PromptInput[] = [];
  const synthetics: SyntheticInput[] = [];
  const interrupts: { sessionID: string; resume?: boolean | undefined }[] = [];
  const removed: string[] = [];
  const assertions: Parameters<Host["permission"]["assert"]>[0][] = [];
  const contextHooks: Parameters<ContextHook>[1][] = [];
  const promptHooks: Parameters<PromptHook>[1][] = [];
  const permissionHooks: Parameters<Host["permission"]["hook"]>[1][] = [];
  const commands = new Map<string, Command>();
  const agents = new Map<
    string,
    {
      description?: string | undefined;
      mode: "subagent" | "primary" | "all";
      hidden: boolean;
      system?: string | undefined;
      permissions: PermissionRuleList;
    }
  >();
  const control = {
    failPrompt: undefined as Error | undefined,
    failAssert: undefined as Error | undefined,
    failWait: undefined as Error | undefined,
    failSynthetic: undefined as Error | undefined,
    waitCalls: [] as string[],
    gate: undefined as Promise<void> | undefined,
  };
  let handlers: Handlers | undefined;
  let childCount = 0;
  const lifecycle = new AbortController();
  const subscriptions: AbortSignal[] = [];

  const addSession = (session: Partial<FakeSession> & { id: string }) => {
    const entry: FakeSession = {
      directory: config.directory,
      messages: [],
      settled: false,
      archived: false,
      instructions: new Map(),
      waiters: [],
      ...session,
    };
    sessions.set(entry.id, entry);
    return entry;
  };
  const attempt = <Value>(action: () => Value) => {
    try {
      return Promise.resolve(action());
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  };
  const find = (sessionID: string) => {
    const session = sessions.get(sessionID);
    if (!session) throw missing();
    return session;
  };

  const register: {
    [Name in keyof HookCallbacks]: (callback: HookCallbacks[Name]) => void;
  } = {
    context: (callback) => contextHooks.push(callback),
    prompt: (callback) => promptHooks.push(callback),
  };
  function hook<Name extends keyof HookCallbacks>(
    name: Name,
    callback: HookCallbacks[Name],
  ) {
    register[name](callback);
    return Promise.resolve(undefined);
  }

  const host: Host = {
    location: { directory: config.directory },
    options: config.options ?? {},
    agent: {
      get({ agentID }) {
        const agent =
          agents.get(agentID) ?? config.existingAgents?.get(agentID);
        if (!agent) return Promise.reject(missing());
        return Promise.resolve({ data: { permissions: agent.permissions } });
      },
      list() {
        return Promise.resolve({
          data: [...agents.values()].filter((agent) => !agent.hidden),
        });
      },
      transform(callback) {
        callback({
          update(id, update) {
            const agent = agents.get(id) ?? {
              mode: "all" as const,
              hidden: false,
              permissions: [
                { action: "*", resource: "*", effect: "allow" as const },
                { action: "bash", resource: "*", effect: "ask" as const },
              ],
            };
            update(agent);
            agents.set(id, agent);
          },
        });
        return Promise.resolve(undefined);
      },
    },
    command: {
      transform(callback) {
        callback({
          add(command) {
            commands.set(command.name, command);
          },
        });
        return Promise.resolve(undefined);
      },
    },
    event: {
      subscribe: ({ signal }) => {
        subscriptions.push(signal);
        return feed.iterate(signal);
      },
    },
    model: {
      list: () => Promise.resolve({ data: config.models ?? [] }),
    },
    permission: {
      assert(input) {
        assertions.push(input);
        return control.failAssert
          ? Promise.reject(control.failAssert)
          : Promise.resolve();
      },
      hook(...[, callback]) {
        permissionHooks.push(callback);
        return Promise.resolve(undefined);
      },
    },
    rpc: {
      register(...[, registered]) {
        handlers = registered;
        const registration: Registration = {
          events: {
            emit(name, data) {
              emitted.push({ name, data });
              return Promise.resolve();
            },
          },
        };
        return Promise.resolve(registration);
      },
    },
    session: {
      get({ sessionID }) {
        const session = sessions.get(sessionID);
        if (!session) return Promise.reject(missing());
        return Promise.resolve({
          id: session.id,
          location: { directory: session.directory },
          time: {
            created: 1,
            updated: 1,
            ...(session.busy === undefined ? {} : { busy: session.busy }),
            ...(session.idle === undefined ? {} : { idle: session.idle }),
          },
          ...(session.agent === undefined ? {} : { agent: session.agent }),
          ...(session.model === undefined ? {} : { model: session.model }),
          ...(session.permissions === undefined
            ? {}
            : { permissions: session.permissions }),
          ...(session.metadata === undefined
            ? {}
            : { metadata: session.metadata }),
          ...(session.outcome === undefined
            ? {}
            : { outcome: session.outcome }),
        });
      },
      async create(input) {
        if (input === undefined) throw new Error("A session needs input");
        await control.gate;
        created.push(input);
        childCount += 1;
        const metadata = { ...input.metadata };
        addSession({
          id: `ses_child_${String(childCount)}`,
          directory: input.location?.directory ?? config.directory,
          ...(input.agent === undefined || input.agent === null
            ? {}
            : { agent: input.agent }),
          ...(input.model === undefined || input.model === null
            ? {}
            : { model: input.model }),
          ...(input.permissions === undefined || input.permissions === null
            ? {}
            : { permissions: [...input.permissions] }),
          metadata,
        });
        return { id: `ses_child_${String(childCount)}` };
      },
      update: ({ sessionID, archived }) =>
        attempt(() => {
          find(sessionID).archived = archived === true;
        }),
      remove: ({ sessionID }) =>
        attempt(() => {
          find(sessionID);
          sessions.delete(sessionID);
          removed.push(sessionID);
        }),
      prompt(input) {
        prompts.push(input);
        return control.failPrompt
          ? Promise.reject(control.failPrompt)
          : Promise.resolve(undefined);
      },
      synthetic(input) {
        synthetics.push(input);
        return control.failSynthetic
          ? Promise.reject(control.failSynthetic)
          : Promise.resolve({ id: input.id ?? "msg_synthetic" });
      },
      interrupt: ({ sessionID, resume }) =>
        attempt(() => {
          interrupts.push({ sessionID, resume });
          settle(find(sessionID), "interrupted");
          return { interrupted: true };
        }),
      wait({ sessionID }, options) {
        control.waitCalls.push(sessionID);
        if (control.failWait) return Promise.reject(control.failWait);
        const session = sessions.get(sessionID);
        if (!session) return Promise.reject(missing());
        if (session.settled) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          session.waiters.push({ resolve, reject });
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
      context: ({ sessionID }) => attempt(() => find(sessionID).messages),
      instructions: {
        entry: {
          list: ({ sessionID }) =>
            attempt(() =>
              [...find(sessionID).instructions].map(([key, value]) => ({
                key,
                value,
              })),
            ),
          put: ({ sessionID, key, value }) =>
            attempt(() => {
              find(sessionID).instructions.set(key, value);
            }),
        },
      },
      hook,
    },
    storage: {
      get: (key) => Promise.resolve(storage.get(key)),
      set(key, value) {
        storage.set(key, value);
        return Promise.resolve();
      },
      remove(key) {
        storage.delete(key);
        return Promise.resolve();
      },
      scan({ prefix, after, limit }) {
        const keys = [...storage.keys()]
          .filter((key) => key.startsWith(prefix))
          .sort()
          .filter((key) => after === undefined || key > after);
        const page = keys.slice(0, limit ?? keys.length);
        const next = keys.length > page.length ? page.at(-1) : undefined;
        const entries = page.flatMap((key) => {
          const value = storage.get(key);
          return value === undefined ? [] : [{ key, value }];
        });
        return Promise.resolve({
          entries,
          ...(next === undefined ? {} : { next }),
        });
      },
    },
    vcs: {
      get: () =>
        Promise.resolve({
          data: {
            branch:
              config.vcsBranch === undefined
                ? {}
                : { current: config.vcsBranch },
          },
        }),
    },
  };

  function vanish(sessionID: string) {
    const session = find(sessionID);
    sessions.delete(sessionID);
    for (const waiter of session.waiters.splice(0)) waiter.reject(missing());
  }

  function settle(
    session: FakeSession,
    outcome: "succeeded" | "failed" | "interrupted",
  ) {
    session.outcome = outcome;
    session.settled = true;
    for (const waiter of session.waiters.splice(0)) waiter.resolve();
  }

  const callContext = (signal = lifecycle.signal) => ({
    signal,
    error(...args: unknown[]): never {
      const [type, message] = args;
      throw new RpcFailure(String(type), String(message));
    },
  });

  interface Failure {
    readonly type: string;
    readonly message: string;
  }
  const failed = (result: object): result is Failure =>
    "type" in result && "message" in result;

  function rpc() {
    if (!handlers)
      throw new Error("The plugin did not register the Review RPC");
    const registered = handlers;
    const succeeded = <Result extends object>(
      result: Result,
    ): result is Exclude<Result, Failure> => {
      if (failed(result)) throw new RpcFailure(result.type, result.message);
      return true;
    };
    const settle = <Result extends object>(result: Result) => {
      if (succeeded(result)) return result;
      throw new Error("A failed call must throw");
    };
    return {
      async start(
        input: Parameters<Handlers["start"]>[0],
        signal?: AbortSignal,
      ) {
        return settle(await registered.start(input, callContext(signal)));
      },
      async wait(input: Parameters<Handlers["wait"]>[0]) {
        return settle(await registered.wait(input, callContext()));
      },
      async cancel(input: Parameters<Handlers["cancel"]>[0]) {
        return settle(await registered.cancel(input, callContext()));
      },
      async status(input: Parameters<Handlers["status"]>[0]) {
        return settle(await registered.status(input, callContext()));
      },
      async targets(input: Parameters<Handlers["targets"]>[0]) {
        return settle(await registered.targets(input, callContext()));
      },
      async progress(
        input: Parameters<Handlers["progress"]>[0],
        signal?: AbortSignal,
      ) {
        return settle(await registered.progress(input, callContext(signal)));
      },
    };
  }

  return {
    host,
    rpc,
    sessions,
    storage,
    emitted,
    created,
    prompts,
    synthetics,
    interrupts,
    removed,
    assertions,
    commands,
    agents,
    control,
    addSession,
    find,
    vanish,
    subscriptions,
    push: (event: HostEvent) => {
      feed.push(event);
    },
    /** Ends a reviewer session the way the server does when the model stops. */
    finish(
      sessionID: string,
      outcome: "succeeded" | "failed" | "interrupted",
      text?: string,
    ) {
      const session = find(sessionID);
      if (text !== undefined) {
        session.messages.push({
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text }],
        });
      }
      settle(session, outcome);
    },
    hooks: {
      context(agent: string, available: string[]) {
        const event: ContextEvent = {
          agent,
          tools: Object.fromEntries(
            available.map((name) => [name, { description: name, input: {} }]),
          ),
        };
        for (const hook of contextHooks) hook(event);
        return Object.keys(event.tools);
      },
      permission(input: {
        sessionID: string;
        agent?: string;
        action: string;
        effect: PermissionEvent["effect"];
      }) {
        const event: PermissionEvent = { ...input };
        for (const hook of permissionHooks) hook(event);
        return { effect: event.effect, message: event.message };
      },
      async prompt(sessionID: string) {
        const event: PromptEvent = { sessionID };
        for (const hook of promptHooks) await hook(event);
      },
    },
  };
}

export type ServerFake = ReturnType<typeof fakeServerHost>;
