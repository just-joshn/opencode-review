import type { RpcEventPayload } from "@opencode/client/promise/api";
import type { LocationRef } from "@opencode/client";
import type { SlotClaim } from "@opencode/plugin/tui/context";
import { createSignal } from "solid-js";
import type { Review, Exited, Started } from "../src/rpc.js";
import type { Host } from "../src/tui.js";

type Api = ReturnType<Host["client"]["rpc"]>;
type Route = ReturnType<Host["ui"]["router"]["current"]>;
type Layer = Parameters<Host["keymap"]["layer"]>[0];
type Events = keyof RpcEventsOf;
interface RpcEventsOf {
  entered: Started;
  exited: Exited;
  activity: {
    sessionID: string;
    turnID: string;
    callID: string;
    tool: string;
    state: string;
    input: Record<string, unknown>;
  };
  pick: { sessionID: string };
  queued: { sessionID: string; message: string };
}
type Listeners = {
  [Name in Events]: Set<
    (event: RpcEventPayload<typeof Review, Name>) => Promise<void> | void
  >;
};
type Status = Awaited<ReturnType<Api["status"]>>;
type RpcOptions = Parameters<Api["start"]>[1];
type StartInput = Parameters<Api["start"]>[0];
type WaitInput = Parameters<Api["wait"]>[0];
type CancelInput = Parameters<Api["cancel"]>[0];
type TargetsInput = Parameters<Api["targets"]>[0];

export interface Choice {
  /** The title of the option the user picks, or undefined to dismiss the dialog. */
  pick?: string;
}

export interface SelectCall {
  title: string;
  placeholder: string | undefined;
  current: unknown;
  entries: { title: string; description: string | undefined }[];
  search: ((query: string) => string[]) | undefined;
}

export interface FakeTuiOptions {
  location?: LocationRef | undefined;
  defaultLocation?: LocationRef;
  route?: Route;
  sessions?: Record<string, LocationRef>;
  model?: ReturnType<Host["ui"]["model"]["current"]>;
  status?: Record<string, "idle" | "running">;
  pending?: Record<string, unknown[]>;
}

const unscripted = (name: string) => () =>
  Promise.reject(new Error(`${name} was not scripted`));

export function fakeTuiHost(config: FakeTuiOptions = {}) {
  const [route, setRoute] = createSignal<Route>(
    config.route ?? { type: "home" },
  );
  const listeners: Listeners = {
    entered: new Set(),
    exited: new Set(),
    activity: new Set(),
    pick: new Set(),
    queued: new Set(),
  };
  const calls = {
    start: [] as { input: StartInput; options: RpcOptions }[],
    wait: [] as { input: WaitInput; options: RpcOptions }[],
    status: [] as { sessionID: string; options: RpcOptions }[],
    cancel: [] as { input: CancelInput; options: RpcOptions }[],
    targets: [] as { input: TargetsInput; options: RpcOptions }[],
  };
  const script = {
    start: unscripted("start") as (
      input: StartInput,
    ) => Promise<Awaited<ReturnType<Api["start"]>>>,
    wait: unscripted("wait") as (
      input: WaitInput,
    ) => Promise<Awaited<ReturnType<Api["wait"]>>>,
    status: (): Promise<Status> =>
      Promise.resolve({ active: null, latest: null }),
    cancel: (): Promise<{ interrupted: boolean }> =>
      Promise.resolve({ interrupted: true }),
    targets: unscripted("targets") as (
      input: TargetsInput,
    ) => Promise<Awaited<ReturnType<Api["targets"]>>>,
  };
  const dialogs = {
    selects: [] as Choice[],
    prompts: [] as (string | undefined)[],
    selectCalls: [] as SelectCall[],
    promptCalls: [] as {
      title: string;
      placeholder: string | undefined;
      value: string | undefined;
    }[],
  };
  const toasts: { message: string; variant: string | undefined }[] = [];
  const navigations: { type: string; sessionID?: string }[] = [];
  const panelOpens: string[] = [];
  const sessionsCreated: {
    location: LocationRef;
    model: { id: string; providerID: string; variant?: string } | undefined;
  }[] = [];
  const sessionsRemoved: string[] = [];
  const claims: SlotClaim[] = [];
  const removedClaims: SlotClaim[] = [];
  const layers: Layer[] = [];
  const state = {
    status: { ...config.status },
    pending: { ...config.pending },
  };

  const api: Api = {
    start: (input, options) => {
      calls.start.push({ input, options });
      return script.start(input);
    },
    wait: (input, options) => {
      calls.wait.push({ input, options });
      return script.wait(input);
    },
    cancel: (input, options) => {
      calls.cancel.push({ input, options });
      return script.cancel();
    },
    status: (input, options) => {
      calls.status.push({ sessionID: input.sessionID, options });
      return script.status();
    },
    targets: (input, options) => {
      calls.targets.push({ input, options });
      return script.targets(input);
    },
    progress: () => Promise.resolve({ events: [], cursor: 0, done: true }),
    events: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.resolve({ done: true as const, value: undefined }),
        }),
      }),
      on(name, handler) {
        listeners[name].add(handler);
        return () => {
          listeners[name].delete(handler);
        };
      },
    },
  };

  const host: Host = {
    location: config.location,
    client: {
      rpc: () => api,
      session: {
        create(input) {
          sessionsCreated.push(input);
          return Promise.resolve({ id: "ses_created" });
        },
        remove({ sessionID }) {
          sessionsRemoved.push(sessionID);
          return Promise.resolve();
        },
      },
    },
    data: {
      session: {
        get(sessionID) {
          const location = config.sessions?.[sessionID];
          return location === undefined ? undefined : { location };
        },
        status: (sessionID) => state.status[sessionID] ?? "idle",
        pending: { list: (sessionID) => state.pending[sessionID] ?? [] },
      },
      location: {
        default: () => config.defaultLocation ?? { directory: "/default" },
      },
    },
    keymap: {
      layer(factory) {
        layers.push(factory);
      },
    },
    ui: {
      dialog: {
        prompt(options) {
          dialogs.promptCalls.push({
            title: options.title,
            placeholder: options.placeholder,
            value: options.value,
          });
          if (dialogs.prompts.length === 0)
            return Promise.reject(new Error("No prompt answer was scripted"));
          return Promise.resolve(dialogs.prompts.shift());
        },
        select(options) {
          dialogs.selectCalls.push({
            title: options.title,
            placeholder: options.placeholder,
            current: options.current,
            entries: options.options.map((entry) => ({
              title: entry.title,
              description: entry.description,
            })),
            search: options.search
              ? (query) =>
                  (options.search?.(query, options.options) ?? []).map(
                    (entry) => entry.title,
                  )
              : undefined,
          });
          const answer = dialogs.selects.shift();
          if (!answer)
            return Promise.reject(new Error("No select answer was scripted"));
          const chosen = options.options.find(
            (entry) => entry.title === answer.pick,
          );
          return Promise.resolve(chosen?.value);
        },
      },
      toast: {
        show: (options) => {
          toasts.push({ message: options.message, variant: options.variant });
        },
      },
      router: {
        current: route,
        navigate(destination) {
          navigations.push(
            "sessionID" in destination
              ? { type: destination.type, sessionID: destination.sessionID }
              : { type: destination.type },
          );
          if (destination.type === "session")
            setRoute({ type: "session", sessionID: destination.sessionID });
        },
      },
      panel: {
        open(name) {
          panelOpens.push(name);
          return true;
        },
      },
      model: { current: () => config.model },
      slot(claim) {
        claims.push(claim);
        return () => {
          removedClaims.push(claim);
        };
      },
    },
  };

  const base = {
    id: "evt_fake",
    created: 1,
    location: { directory: "/work" },
  };
  const emit = {
    async entered(data: Started) {
      for (const listener of listeners.entered)
        await listener({ ...base, type: "rpc.review.entered", data });
    },
    async exited(data: Exited) {
      for (const listener of listeners.exited)
        await listener({ ...base, type: "rpc.review.exited", data });
    },
    async activity(data: RpcEventsOf["activity"]) {
      for (const listener of listeners.activity)
        await listener({ ...base, type: "rpc.review.activity", data });
    },
    async queued(data: RpcEventsOf["queued"]) {
      for (const listener of listeners.queued)
        await listener({ ...base, type: "rpc.review.queued", data });
    },
    async pick(data: RpcEventsOf["pick"]) {
      for (const listener of listeners.pick)
        await listener({ ...base, type: "rpc.review.pick", data });
    },
  };

  return {
    host,
    calls,
    script,
    dialogs,
    toasts,
    navigations,
    panelOpens,
    sessionsCreated,
    sessionsRemoved,
    claims,
    removedClaims,
    setRoute,
    emit,
    listenerCount: () =>
      Object.values(listeners).reduce((sum, set) => sum + set.size, 0),
    state,
    layers: () => layers.map((factory) => factory()),
    layer() {
      const found = layers
        .map((factory) => factory())
        .find((entry) => entry.mode === "global");
      if (!found) throw new Error("The plugin registered no global layer");
      return found;
    },
    command(id: string) {
      for (const factory of layers) {
        const found = factory().commands?.find((entry) => entry.id === id);
        if (found) return found;
      }
      throw new Error(`No command ${id}`);
    },
  };
}

export type TuiFake = ReturnType<typeof fakeTuiHost>;
