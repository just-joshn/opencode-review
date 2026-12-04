/// <reference lib="dom" />

import type { RpcClient } from "@opencode/client/promise/api";
import { Plugin } from "@opencode/plugin/tui";
import type { LocationRef } from "@opencode/client";
import type { Context, Dialog, Toast } from "@opencode/plugin/tui/context";
import { jsx } from "@opentui/solid/jsx-runtime";
import { createEffect, createSignal, Show } from "solid-js";
import { targetFromText, trimReviewText } from "./arguments.mjs";
import { Review, type Exited, type Started } from "./rpc.js";
import type { ReviewTarget } from "./schema.js";

const panel = "opencode-review.results";
const reviewDescription = "review my current changes and find issues";
const presets = [
  {
    title: "Review against a base branch",
    description: "(PR Style)",
    value: "baseBranch",
  },
  { title: "Review uncommitted changes", value: "uncommittedChanges" },
  { title: "Review a commit", value: "commit" },
  { title: "Custom review instructions", value: "custom" },
] as const;

const disabledError = "'/review' is disabled while a task is in progress.";
const startedText = (run: Pick<Started, "user_facing_hint">) =>
  `>> Code review started: ${run.user_facing_hint} <<`;
const finishedText = "<< Code review finished >>";
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const showError = (toast: Toast, error: unknown) => {
  toast.show({ message: errorMessage(error), variant: "error" });
};

async function chooseCustom(
  dialog: Pick<Dialog, "prompt">,
): Promise<ReviewTarget | undefined> {
  let typed = "";
  for (;;) {
    const input = await dialog.prompt({
      title: "Custom review instructions",
      placeholder: "Type instructions and press Enter",
      value: typed,
    });
    if (input === undefined) return;
    typed = input;
    const instructions = trimReviewText(input);
    if (instructions !== "") return { type: "custom", instructions };
  }
}

const detail = (input: Record<string, unknown>) => {
  for (const key of [
    "command",
    "filePath",
    "path",
    "pattern",
    "url",
    "query",
  ]) {
    const value = input[key];
    if (typeof value === "string" && value !== "")
      return value.replace(/\s+/g, " ").trim();
  }
  return undefined;
};
const activityText = (tool: string, input: Record<string, unknown>) => {
  const target = detail(input);
  return target === undefined ? tool : `${tool}: ${target}`;
};
const elapsedText = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0
    ? `${String(minutes)}m ${String(seconds % 60)}s`
    : `${String(seconds)}s`;
};

type Ui = Context["ui"];

/** The part of the OpenCode TUI context that this plugin uses. */
export interface Host {
  readonly location: Context["location"];
  readonly client: {
    readonly rpc: (definition: typeof Review) => RpcClient<typeof Review>;
    readonly session: {
      readonly create: (input: {
        readonly location: LocationRef;
        readonly model:
          | {
              readonly id: string;
              readonly providerID: string;
              readonly variant?: string;
            }
          | undefined;
      }) => Promise<{ readonly id: string }>;
      readonly remove: (input: { readonly sessionID: string }) => Promise<void>;
    };
  };
  readonly data: {
    readonly session: {
      readonly get: (
        sessionID: string,
      ) => { readonly location: LocationRef } | undefined;
      readonly status: (sessionID: string) => "idle" | "running";
      readonly pending: {
        readonly list: (sessionID: string) => readonly unknown[];
      };
    };
    readonly location: { readonly default: () => LocationRef };
  };
  readonly keymap: Pick<Context["keymap"], "layer">;
  readonly ui: {
    readonly dialog: Pick<Dialog, "prompt" | "select">;
    readonly toast: Toast;
    readonly router: Pick<Ui["router"], "current" | "navigate">;
    readonly panel: Pick<Ui["panel"], "open">;
    readonly model: Pick<Ui["model"], "current">;
    readonly slot: Ui["slot"];
  };
}

export function setup(ctx: Host) {
  const api = ctx.client.rpc(Review);
  const ui = ctx.ui;
  const [active, setActive] = createSignal<Record<string, Started | undefined>>(
    {},
  );
  const [reports, setReports] = createSignal<
    Record<string, Exited | undefined>
  >({});
  const [activity, setActivity] = createSignal<
    Record<string, string | undefined>
  >({});
  const [clock, setClock] = createSignal(Date.now());
  const startedAt = new Map<string, number>();
  const ticker = setInterval(() => {
    setClock(Date.now());
  }, 1000);
  ticker.unref();
  const [pick, setPick] = createSignal<string>();
  const currentSession = () => {
    const route = ui.router.current();
    return route.type === "session" ? route.sessionID : undefined;
  };
  const locationFor = (sessionID?: string) => {
    const session =
      sessionID !== undefined ? ctx.data.session.get(sessionID) : undefined;
    return {
      location:
        session?.location ?? ctx.location ?? ctx.data.location.default(),
    };
  };

  const onEntered = (run: Started) => {
    const latest = reports()[run.sessionID];
    if (latest && latest.turn.id >= run.turn.id) return;
    if (!startedAt.has(run.turn.id)) startedAt.set(run.turn.id, Date.now());
    setActive((runs) => ({ ...runs, [run.sessionID]: run }));
  };
  const onExited = (report: Exited) => {
    const running = active()[report.sessionID];
    if (running?.turn.id === report.turn.id) {
      startedAt.delete(report.turn.id);
      setActive((runs) => ({ ...runs, [report.sessionID]: undefined }));
      setActivity((state) => ({ ...state, [report.sessionID]: undefined }));
    }
    const latest = reports()[report.sessionID];
    if (!latest || latest.turn.id <= report.turn.id)
      setReports((runs) => ({ ...runs, [report.sessionID]: report }));
  };
  const stopEntered = api.events.on("entered", ({ data }) => {
    onEntered(data);
  });
  const stopExited = api.events.on("exited", ({ data }) => {
    onExited(data);
  });
  const stopActivity = api.events.on("activity", ({ data }) => {
    if (active()[data.sessionID]?.turn.id !== data.turnID) return;
    setActivity((state) => ({
      ...state,
      [data.sessionID]: activityText(data.tool, data.input),
    }));
  });
  const stopQueued = api.events.on("queued", ({ data }) => {
    if (data.sessionID !== currentSession()) return;
    ui.toast.show({ message: data.message, variant: "warning" });
  });
  const stopPick = api.events.on("pick", ({ data }) => {
    setPick(data.sessionID);
  });

  const noTargets = {
    currentBranch: null,
    branches: [] as string[],
    commits: [] as { sha: string; title: string }[],
  };

  async function chooseTarget(
    sessionID: string | undefined,
  ): Promise<ReviewTarget | undefined> {
    const options = locationFor(sessionID);
    let last: (typeof presets)[number]["value"] | undefined;
    for (;;) {
      const preset = await ui.dialog.select({
        title: "Select a review preset",
        options: presets,
        ...(last === undefined ? {} : { current: last }),
      });
      if (!preset) return;
      last = preset;
      if (preset === "uncommittedChanges") return { type: preset };
      if (preset === "custom") {
        const target = await chooseCustom(ui.dialog);
        if (target) return target;
      }
      if (preset === "baseBranch") {
        const { currentBranch, branches } = await api
          .targets({ sessionID, kind: "branch" }, options)
          .catch(() => noTargets);
        const branch = await ui.dialog.select({
          title: `Select a base branch · Current branch: ${currentBranch ?? "(detached HEAD)"}`,
          placeholder: "Type to search branches",
          options: branches.map((value) => ({ title: value, value })),
          search: (query, entries) =>
            entries.filter((entry) =>
              entry.title.toLowerCase().includes(query.toLowerCase()),
            ),
        });
        if (branch !== undefined) return { type: preset, branch };
      }
      if (preset === "commit") {
        const { commits } = await api
          .targets({ sessionID, kind: "commit" }, options)
          .catch(() => noTargets);
        const commit = await ui.dialog.select({
          title: "Select a commit to review",
          placeholder: "Type to search commits",
          options: commits.map((value) => ({ title: value.title, value })),
          search: (query, entries) =>
            entries.filter((entry) =>
              `${entry.value.title} ${entry.value.sha}`
                .toLowerCase()
                .includes(query.toLowerCase()),
            ),
        });
        if (commit) return { type: preset, ...commit };
      }
    }
  }

  async function runReview(instructions?: string, gated = false) {
    let sessionID = currentSession();
    if (
      !gated &&
      sessionID !== undefined &&
      (active()[sessionID] !== undefined ||
        ctx.data.session.status(sessionID) === "running" ||
        ctx.data.session.pending.list(sessionID).length > 0)
    )
      throw new Error(disabledError);
    const selection = ui.model.current();
    const model = selection
      ? {
          id: selection.modelID,
          providerID: selection.providerID,
          ...(selection.variant !== undefined
            ? { variant: selection.variant }
            : {}),
        }
      : undefined;
    const options = locationFor(sessionID);
    const trimmed = instructions?.trim() ?? "";
    const target =
      trimmed !== "" ? targetFromText(trimmed) : await chooseTarget(sessionID);
    if (!target) return;
    const isNew = sessionID === undefined;
    if (sessionID === undefined) {
      const session = await ctx.client.session.create({ ...options, model });
      sessionID = session.id;
    }
    const run = await api
      .start({ sessionID, target, model }, options)
      .catch(async (error: unknown) => {
        if (isNew) {
          const status = await api
            .status({ sessionID }, options)
            .catch(() => undefined);
          if (status && !status.active && !status.latest) {
            await ctx.client.session
              .remove({ sessionID })
              .catch(() => undefined);
          }
        }
        throw error;
      });
    if (isNew) ui.router.navigate({ type: "session", sessionID });
    onEntered(run);
    try {
      onExited(await api.wait({ sessionID, turnID: run.turn.id }, options));
    } catch (error) {
      const status = await api
        .status({ sessionID }, options)
        .catch(() => undefined);
      if (!status?.active && active()[sessionID]?.turn.id === run.turn.id) {
        const parentID = sessionID;
        setActive((runs) => ({ ...runs, [parentID]: undefined }));
      }
      if (status?.latest) onExited(status.latest);
      if (status?.active) onEntered(status.active);
      throw error;
    }
  }

  async function cancelReview() {
    const sessionID = currentSession();
    const run = sessionID !== undefined ? active()[sessionID] : undefined;
    if (!run) return;
    await api
      .cancel(
        {
          sessionID: run.sessionID,
          delegateSessionID: run.delegateSessionID,
        },
        locationFor(run.sessionID),
      )
      .catch((error: unknown) => {
        showError(ui.toast, error);
      });
  }
  const reviewing = () => active()[currentSession() ?? ""] !== undefined;

  ctx.keymap.layer(() => ({
    priority: 100,
    commands: [
      {
        id: "opencode-review.interrupt",
        title: "Interrupt code review",
        bind: "escape",
        enabled: reviewing,
        run: cancelReview,
      },
    ],
  }));
  ctx.keymap.layer(() => ({
    mode: "global",
    priority: 100,
    commands: [
      {
        id: "opencode-review.start",
        title: reviewDescription,
        palette: true,
        run: (input) =>
          runReview(input).catch((error: unknown) => {
            showError(ui.toast, error);
          }),
      },
      {
        id: "opencode-review.results",
        title: "Show the latest code review",
        palette: true,
        enabled: () => currentSession() !== undefined,
        async run() {
          const sessionID = currentSession();
          if (sessionID === undefined) return;
          try {
            const status = await api.status(
              { sessionID },
              locationFor(sessionID),
            );
            if (status.latest) onExited(status.latest);
            ui.panel.open(panel);
          } catch (error) {
            showError(ui.toast, error);
          }
        },
      },
      {
        id: "opencode-review.cancel",
        title: "Interrupt code review",
        palette: true,
        bind: "ctrl+c",
        enabled: reviewing,
        run: cancelReview,
      },
    ],
  }));
  const stopPicker = ui.slot({
    append: "app",
    render: () => {
      createEffect(() => {
        const sessionID = currentSession();
        if (sessionID !== undefined && pick() === sessionID) {
          setPick(undefined);
          runReview(undefined, true).catch((error: unknown) => {
            showError(ui.toast, error);
          });
        }
      });
      return null;
    },
  });
  const stopStatus = ui.slot({
    append: "session.composer.top",
    render(props) {
      createEffect(() => {
        const sessionID = props.sessionID;
        api
          .status({ sessionID }, locationFor(sessionID))
          .then(({ active, latest }) => {
            if (active) onEntered(active);
            if (latest) onExited(latest);
          })
          .catch((error: unknown) => {
            showError(ui.toast, error);
          });
      });
      return Show({
        get when() {
          return active()[props.sessionID];
        },
        children: (run: () => Started) =>
          jsx("box", {
            flexDirection: "column",
            get children() {
              const current = activity()[props.sessionID];
              const begun = startedAt.get(run().turn.id) ?? clock();
              const seconds = Math.max(0, Math.floor((clock() - begun) / 1000));
              return [
                jsx("text", { children: startedText(run()) }),
                ...(current === undefined
                  ? []
                  : [jsx("text", { children: current })]),
                jsx("text", {
                  children: `${elapsedText(seconds)} • esc to interrupt`,
                }),
              ];
            },
          }),
      });
    },
  });
  const stopPanel = ui.slot({
    append: "session.panel",
    render: (props) =>
      Show({
        get when() {
          return props.name === panel;
        },
        get children() {
          return jsx("scrollbox", {
            width: "100%",
            height: "100%",
            padding: 1,
            get children() {
              const report = reports()[props.sessionID];
              return report === undefined
                ? jsx("text", { children: "No code review results yet." })
                : [
                    jsx("text", { children: startedText(report) }),
                    jsx("text", { children: finishedText }),
                    jsx("text", { children: report.text }),
                  ];
            },
          });
        },
      }),
  });
  return () => {
    stopEntered();
    stopExited();
    stopActivity();
    stopQueued();
    clearInterval(ticker);
    stopPick();
    stopPicker();
    stopStatus();
    stopPanel();
  };
}

export default Plugin.define({ id: "opencode-review", setup });
