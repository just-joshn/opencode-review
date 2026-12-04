/// <reference lib="dom" />

import { Plugin } from "@opencode/plugin/tui";
import type { Dialog, Toast } from "@opencode/plugin/tui/context";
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

const startedText = (run: Pick<Started, "user_facing_hint">) =>
  `>> Code review started: ${run.user_facing_hint} <<`;
const finishedText = "<< Code review finished >>";
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const showError = (toast: Toast, error: unknown) => {
  toast.show({ message: errorMessage(error), variant: "error" });
};

async function chooseCustom(dialog: Dialog): Promise<ReviewTarget | undefined> {
  for (;;) {
    const input = await dialog.prompt({
      title: "Custom review instructions",
      placeholder: "Type instructions and press Enter",
    });
    if (input === undefined) return;
    const instructions = trimReviewText(input);
    if (instructions !== "") return { type: "custom", instructions };
  }
}

export default Plugin.define({
  id: "opencode-review",
  setup(ctx) {
    const api = ctx.client.rpc(Review);
    const ui = ctx.ui;
    const [active, setActive] = createSignal<
      Record<string, Started | undefined>
    >({});
    const [reports, setReports] = createSignal<
      Record<string, Exited | undefined>
    >({});
    const [activity, setActivity] = createSignal<
      Record<string, string | undefined>
    >({});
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

    const onEntered = ({ data }: { data: Started }) => {
      const latest = reports()[data.sessionID];
      if (latest && latest.turn.id >= data.turn.id) return;
      setActive((runs) => ({ ...runs, [data.sessionID]: data }));
    };
    const onExited = ({ data }: { data: Exited }) => {
      const running = active()[data.sessionID];
      if (running?.turn.id === data.turn.id) {
        setActive((runs) => ({ ...runs, [data.sessionID]: undefined }));
        setActivity((state) => ({ ...state, [data.sessionID]: undefined }));
      }
      const latest = reports()[data.sessionID];
      if (!latest || latest.turn.id <= data.turn.id)
        setReports((runs) => ({ ...runs, [data.sessionID]: data }));
    };
    const stopEntered = api.events.on("entered", onEntered);
    const stopExited = api.events.on("exited", onExited);
    const stopActivity = api.events.on("activity", ({ data }) => {
      if (active()[data.sessionID]?.turn.id !== data.turnID) return;
      setActivity((state) => ({
        ...state,
        [data.sessionID]: `${data.tool}: ${data.state}`,
      }));
    });
    const stopPick = api.events.on("pick", ({ data }) => {
      setPick(data.sessionID);
    });

    async function chooseTarget(
      sessionID: string | undefined,
    ): Promise<ReviewTarget | undefined> {
      const options = locationFor(sessionID);
      for (;;) {
        const preset = await ui.dialog.select({
          title: "Select a review preset",
          options: presets,
        });
        if (!preset) return;
        if (preset === "uncommittedChanges") return { type: preset };
        if (preset === "custom") {
          const target = await chooseCustom(ui.dialog);
          if (target) return target;
        }
        if (preset === "baseBranch") {
          const { currentBranch, branches } = await api.targets(
            { sessionID, kind: "branch" },
            options,
          );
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
          const { commits } = await api.targets(
            { sessionID, kind: "commit" },
            options,
          );
          const commit = await ui.dialog.select({
            title: "Select a commit to review",
            placeholder: "Type to search commits",
            options: commits.map((value) => ({
              title: value.title,
              description: value.sha.slice(0, 7),
              value,
            })),
            search: (query, entries) =>
              entries.filter((entry) =>
                `${entry.value.sha} ${entry.value.title}`
                  .toLowerCase()
                  .includes(query.toLowerCase()),
              ),
          });
          if (commit) return { type: preset, ...commit };
        }
      }
    }

    async function runReview(instructions?: string) {
      let sessionID = currentSession();
      if (sessionID !== undefined && active()[sessionID])
        throw new Error(
          "'/review' is unavailable while code review is running.",
        );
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
        trimmed !== ""
          ? targetFromText(trimmed)
          : await chooseTarget(sessionID);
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
      onEntered({ data: run });
      try {
        onExited({
          data: await api.wait({ sessionID, turnID: run.turn.id }, options),
        });
      } catch (error) {
        const status = await api
          .status({ sessionID }, options)
          .catch(() => undefined);
        if (!status?.active && active()[sessionID]?.turn.id === run.turn.id) {
          const parentID = sessionID;
          setActive((runs) => ({ ...runs, [parentID]: undefined }));
        }
        if (status?.latest) onExited({ data: status.latest });
        if (status?.active) onEntered({ data: status.active });
        throw error;
      }
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [
        {
          id: "opencode-review.start",
          title: reviewDescription,
          palette: true,
          slash: { name: "review" },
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
              if (status.latest) onExited({ data: status.latest });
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
          enabled: () => !!active()[currentSession() ?? ""],
          async run() {
            const sessionID = currentSession();
            const run =
              sessionID !== undefined ? active()[sessionID] : undefined;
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
          },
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
            runReview().catch((error: unknown) => {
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
              if (active) onEntered({ data: active });
              if (latest) onExited({ data: latest });
            })
            .catch((error: unknown) => {
              showError(ui.toast, error);
            });
        });
        return Show({
          get when() {
            return active()[props.sessionID];
          },
          get fallback() {
            return reports()[props.sessionID] === undefined
              ? null
              : jsx("text", { children: finishedText });
          },
          children: (run: () => Started) =>
            jsx("text", {
              get children() {
                const current = activity()[props.sessionID];
                return `${startedText(run())}${current !== undefined ? `  ${current}` : ""}`;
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
      stopPick();
      stopPicker();
      stopStatus();
      stopPanel();
    };
  },
});
