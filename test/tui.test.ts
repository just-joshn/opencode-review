import { deepEqual, equal, match } from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { SlotClaim } from "@opencode/plugin/tui/context";
import type { Exited, Started } from "../src/rpc.js";
import type { FakeTuiOptions, TuiFake } from "./tui_host.js";

// Node resolves Solid to its server build. The TUI runs on Bun, which applies the
// browser condition, and the plugin and the renderer must share that reactive build.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const solid = specifier === "solid-js" || specifier.startsWith("solid-js/");
    return nextResolve(
      specifier,
      solid
        ? { ...context, conditions: ["browser", ...context.conditions] }
        : context,
    );
  },
});
const { testRender } = await import("@opentui/solid");
const { jsx } = await import("@opentui/solid/jsx-runtime");
const { setup } = await import("../src/tui.js");
const { fakeTuiHost } = await import("./tui_host.js");

const panelName = "opencode-review.results";
const run: Started = {
  sessionID: "ses_parent",
  reviewThreadId: "ses_parent",
  delegateSessionID: "ses_child",
  turn: { id: "msg_b", status: "inProgress" },
  target: { type: "uncommittedChanges" },
  user_facing_hint: "current changes",
};
const report: Exited = {
  ...run,
  turn: { id: "msg_b", status: "completed" },
  review_output: null,
  review: "Looks good.",
  text: "The patch looks good.",
};
const inSession: FakeTuiOptions = {
  route: { type: "session", sessionID: "ses_parent" },
  sessions: { ses_parent: { directory: "/work" } },
  model: { providerID: "openai", modelID: "gpt", variant: "high" },
};

function at<Item>(items: readonly Item[], index: number): Item {
  const item = items[index];
  if (item === undefined) throw new Error(`No item at ${String(index)}`);
  return item;
}

function search(
  call: { search: ((query: string) => string[]) | undefined },
  query: string,
) {
  if (!call.search) throw new Error("The picker has no search");
  return call.search(query);
}

async function settle() {
  for (let tick = 0; tick < 10; tick += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

function deferred<Value>() {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<Value>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function boot(
  t: { after: (callback: () => void) => void },
  config: FakeTuiOptions = inSession,
) {
  const fake = fakeTuiHost(config);
  const cleanup = setup(fake.host);
  t.after(cleanup);
  return { fake, cleanup };
}

type Mounted = Awaited<ReturnType<typeof testRender>>;

async function show(
  t: { after: (callback: () => void) => void },
  render: () => ReturnType<SlotClaim["render"]>,
) {
  const screen: Mounted = await testRender(
    () =>
      jsx("box", {
        get children() {
          return [render()];
        },
      }),
    { width: 72, height: 5 },
  );
  t.after(() => {
    screen.renderer.destroy();
  });
  await screen.renderOnce();
  return async () => {
    await screen.renderOnce();
    return screen.captureCharFrame();
  };
}

function enabled(command: ReturnType<TuiFake["command"]>) {
  return typeof command.enabled === "function"
    ? command.enabled()
    : (command.enabled ?? true);
}

function composer(fake: TuiFake, sessionID: string) {
  for (const claim of fake.claims) {
    if (claim.append === "session.composer.top")
      return () => claim.render({ sessionID });
  }
  throw new Error("No composer slot");
}

function uncommitted(fake: TuiFake) {
  fake.dialogs.selects.push({ pick: "Review uncommitted changes" });
  return fake.command("opencode-review.start").run();
}

function app(fake: TuiFake) {
  for (const claim of fake.claims) {
    if (claim.append === "app") return () => claim.render({});
  }
  throw new Error("No app slot");
}

function panel(fake: TuiFake, name: string, sessionID: string) {
  for (const claim of fake.claims) {
    if (claim.append === "session.panel")
      return () =>
        claim.render({
          name,
          sessionID,
          width: 70,
          presentation: "panel",
          focused: true,
          focus: () => undefined,
          close: () => undefined,
          toggleFullscreen: () => undefined,
        });
  }
  throw new Error("No panel slot");
}

await test("the plugin contributes the review commands, a status line and a results panel", (t) => {
  const { fake } = boot(t);
  const layer = fake.layer();
  equal(layer.mode, "global");
  const start = fake.command("opencode-review.start");
  equal(start.title, "review my current changes and find issues");
  equal(start.palette, true);
  equal(start.slash, undefined);
  const cancel = fake.command("opencode-review.cancel");
  equal(cancel.bind, "ctrl+c");
  const interrupt = fake.command("opencode-review.interrupt");
  equal(interrupt.bind, "escape");
  const escapeLayer = fake.layers().find((entry) => entry.mode !== "global");
  equal(escapeLayer?.priority, 100);
  equal(escapeLayer.mode, undefined);
  equal(
    fake.claims.map((claim) => claim.append).join(),
    "app,session.composer.top,session.panel",
  );
});

await test("an inline review shows live progress and finishes with the result", async (t) => {
  const { fake } = boot(t);
  const frame = await show(t, composer(fake, "ses_parent"));
  const exit = deferred<Exited>();
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => exit.promise;
  const finished = uncommitted(fake);
  await settle();
  deepEqual(fake.calls.start, [
    {
      input: {
        sessionID: "ses_parent",
        target: { type: "uncommittedChanges" },
        model: { id: "gpt", providerID: "openai", variant: "high" },
      },
      options: { location: { directory: "/work" } },
    },
  ]);
  match(await frame(), /^>> Code review started: current changes <<\s*$/m);
  await fake.emit.activity({
    sessionID: "ses_parent",
    turnID: "msg_other",
    tool: "grep",
    state: "started",
    callID: "call_grep",
    input: {},
  });
  await fake.emit.activity({
    sessionID: "ses_parent",
    turnID: "msg_b",
    tool: "read",
    state: "started",
    callID: "call_read",
    input: { filePath: "/work/src/a.ts" },
  });
  match(
    await frame(),
    /Code review started: current changes <<\s+read: \/work\/src\/a\.ts\s+0s • esc to interrupt/,
  );
  equal((await frame()).includes("grep"), false);
  exit.resolve(report);
  await finished;
  equal((await frame()).trim(), "");
  deepEqual(at(fake.calls.wait, 0).input, {
    sessionID: "ses_parent",
    turnID: "msg_b",
  });
  deepEqual(fake.toasts, []);
});

await test("a review cannot be started again while one is running", async (t) => {
  const { fake } = boot(t);
  const exit = deferred<Exited>();
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => exit.promise;
  const first = uncommitted(fake);
  await settle();
  await uncommitted(fake);
  deepEqual(fake.toasts, [
    {
      message: "'/review' is disabled while a task is in progress.",
      variant: "error",
    },
  ]);
  equal(fake.calls.start.length, 1);
  exit.resolve(report);
  await first;
});

await test("starting from the home screen creates a session and opens it", async (t) => {
  const { fake } = boot(t, {
    route: { type: "home" },
    model: { providerID: "openai", modelID: "gpt" },
  });
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  await fake.command("opencode-review.start").run("Check error handling");
  deepEqual(fake.sessionsCreated, [
    {
      location: { directory: "/default" },
      model: { id: "gpt", providerID: "openai" },
    },
  ]);
  deepEqual(at(fake.calls.start, 0).input, {
    sessionID: "ses_created",
    target: { type: "custom", instructions: "Check error handling" },
    model: { id: "gpt", providerID: "openai" },
  });
  deepEqual(fake.navigations, [{ type: "session", sessionID: "ses_created" }]);
});

await test("the session location comes from the plugin location before the default", async (t) => {
  const { fake } = boot(t, {
    route: { type: "home" },
    location: { directory: "/plugin" },
  });
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  await uncommitted(fake);
  deepEqual(fake.sessionsCreated[0], {
    location: { directory: "/plugin" },
    model: undefined,
  });
  deepEqual(at(fake.calls.start, 0).options, {
    location: { directory: "/plugin" },
  });
});

await test("a rejected start removes the session it created and reports the error", async (t) => {
  const failing = boot(t, { route: { type: "home" } });
  failing.fake.script.start = () =>
    Promise.reject(new Error("Wait for the turn"));
  await uncommitted(failing.fake);
  deepEqual(failing.fake.sessionsRemoved, ["ses_created"]);
  deepEqual(failing.fake.toasts, [
    { message: "Wait for the turn", variant: "error" },
  ]);
  deepEqual(failing.fake.navigations, []);

  const busy = boot(t, { route: { type: "home" } });
  busy.fake.script.start = () => Promise.reject(new Error("Already running"));
  busy.fake.script.status = () =>
    Promise.resolve({ active: run, latest: null });
  await uncommitted(busy.fake);
  deepEqual(busy.fake.sessionsRemoved, []);

  const finished = boot(t, { route: { type: "home" } });
  finished.fake.script.start = () => Promise.reject(new Error("Late failure"));
  finished.fake.script.status = () =>
    Promise.resolve({ active: null, latest: report });
  await uncommitted(finished.fake);
  deepEqual(finished.fake.sessionsRemoved, []);

  const unreachable = boot(t, { route: { type: "home" } });
  unreachable.fake.script.start = () =>
    Promise.reject(new Error("Server down"));
  unreachable.fake.script.status = () =>
    Promise.reject(new Error("Still down"));
  await uncommitted(unreachable.fake);
  deepEqual(unreachable.fake.sessionsRemoved, []);
  deepEqual(unreachable.fake.toasts, [
    { message: "Server down", variant: "error" },
  ]);

  const existing = boot(t);
  existing.fake.script.start = () => Promise.reject(new Error("Not now"));
  await uncommitted(existing.fake);
  deepEqual(existing.fake.sessionsRemoved, []);
  equal(existing.fake.calls.status.length, 0);
});

await test("inline text is always custom instructions, even when it starts with dashes", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  await fake.command("opencode-review.start").run("--base main --title x");
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "custom",
    instructions: "--base main --title x",
  });
  equal(fake.dialogs.selectCalls.length, 0);
  deepEqual(fake.toasts, []);
});

await test("the review is disabled while the session is busy, queued or already reviewing", async (t) => {
  const message = "'/review' is disabled while a task is in progress.";
  const busy = boot(t, { ...inSession, status: { ses_parent: "running" } });
  await busy.fake.command("opencode-review.start").run();
  await busy.fake.command("opencode-review.start").run("Check it");
  const queued = boot(t, { ...inSession, pending: { ses_parent: [{}] } });
  await queued.fake.command("opencode-review.start").run();
  for (const { fake } of [busy, queued]) {
    deepEqual(
      fake.toasts.map((toast) => toast.message),
      fake.toasts.map(() => message),
    );
    equal(fake.dialogs.selectCalls.length, 0);
    equal(fake.calls.start.length, 0);
  }
  equal(busy.fake.toasts.length, 2);
  equal(queued.fake.toasts.length, 1);
  const idle = boot(t, { ...inSession, status: { ses_other: "running" } });
  idle.fake.script.start = () => Promise.resolve(run);
  idle.fake.script.wait = () => Promise.resolve(report);
  await idle.fake.command("opencode-review.start").run("Check it");
  deepEqual(idle.fake.toasts, []);
});

await test("a message sent during a review is announced as held until the review ends", async (t) => {
  const { fake } = boot(t);
  const notice =
    "Steer messages aren't supported during /review. Press Ctrl+C now to cancel the review.";
  await fake.emit.queued({ sessionID: "ses_other", message: notice });
  deepEqual(fake.toasts, []);
  await fake.emit.queued({ sessionID: "ses_parent", message: notice });
  deepEqual(fake.toasts, [{ message: notice, variant: "warning" }]);
});

await test("a failed wait recovers the real state of the review from the server", async (t) => {
  const finished = boot(t);
  const frame = await show(t, composer(finished.fake, "ses_parent"));
  finished.fake.script.start = () => Promise.resolve(run);
  finished.fake.script.wait = () =>
    Promise.reject(new Error("Connection lost"));
  finished.fake.script.status = () =>
    Promise.resolve({ active: null, latest: report });
  await uncommitted(finished.fake);
  deepEqual(finished.fake.toasts, [
    { message: "Connection lost", variant: "error" },
  ]);
  equal((await frame()).trim(), "");

  const running = boot(t);
  const progress = await show(t, composer(running.fake, "ses_parent"));
  running.fake.script.start = () => Promise.resolve(run);
  running.fake.script.wait = () => Promise.reject(new Error("Timed out"));
  running.fake.script.status = () =>
    Promise.resolve({ active: run, latest: null });
  await uncommitted(running.fake);
  match(await progress(), /Code review started/);

  const lost = boot(t);
  const empty = await show(t, composer(lost.fake, "ses_parent"));
  lost.fake.script.start = () => Promise.resolve(run);
  lost.fake.script.wait = () => Promise.reject(new Error("Gone"));
  lost.fake.script.status = () =>
    Promise.resolve({ active: null, latest: null });
  await uncommitted(lost.fake);
  equal((await empty()).includes("Code review"), false);

  const blind = boot(t);
  blind.fake.script.start = () => Promise.resolve(run);
  blind.fake.script.wait = () => Promise.reject(new Error("Dead"));
  blind.fake.script.status = () => Promise.reject(new Error("Dead too"));
  await uncommitted(blind.fake);
  deepEqual(blind.fake.toasts, [{ message: "Dead", variant: "error" }]);
});

await test("the preset picker starts the preset the user chooses", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.dialogs.selects.push({ pick: "Review uncommitted changes" });
  await fake.command("opencode-review.start").run();
  deepEqual(
    at(fake.dialogs.selectCalls, 0).entries.map((entry) => entry.title),
    [
      "Review against a base branch",
      "Review uncommitted changes",
      "Review a commit",
      "Custom review instructions",
    ],
  );
  equal(at(fake.dialogs.selectCalls, 0).title, "Select a review preset");
  equal(
    at(at(fake.dialogs.selectCalls, 0).entries, 0).description,
    "(PR Style)",
  );
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "uncommittedChanges",
  });

  const dismissed = boot(t);
  dismissed.fake.dialogs.selects.push({});
  await dismissed.fake.command("opencode-review.start").run("   ");
  equal(dismissed.fake.calls.start.length, 0);
  deepEqual(dismissed.fake.toasts, []);
});

await test("custom instructions are asked for again until the user types something", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.dialogs.selects.push({ pick: "Custom review instructions" });
  fake.dialogs.prompts.push("   ", " Check the parser ");
  await fake.command("opencode-review.start").run();
  deepEqual(fake.dialogs.promptCalls, [
    {
      title: "Custom review instructions",
      placeholder: "Type instructions and press Enter",
      value: "",
    },
    {
      title: "Custom review instructions",
      placeholder: "Type instructions and press Enter",
      value: "   ",
    },
  ]);
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "custom",
    instructions: "Check the parser",
  });

  const backed = boot(t);
  backed.fake.script.start = () => Promise.resolve(run);
  backed.fake.script.wait = () => Promise.resolve(report);
  backed.fake.dialogs.selects.push(
    { pick: "Custom review instructions" },
    { pick: "Review uncommitted changes" },
  );
  backed.fake.dialogs.prompts.push(undefined);
  await backed.fake.command("opencode-review.start").run();
  deepEqual(at(backed.fake.calls.start, 0).input.target, {
    type: "uncommittedChanges",
  });
  deepEqual(
    backed.fake.dialogs.selectCalls.map((call) => call.current),
    [undefined, "custom"],
  );
});

await test("the base branch picker lists local branches and filters them by name", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.script.targets = () =>
    Promise.resolve({
      currentBranch: "feature",
      branches: ["main", "Feature-x", "release"],
      commits: [],
    });
  fake.dialogs.selects.push(
    { pick: "Review against a base branch" },
    { pick: "release" },
  );
  await fake.command("opencode-review.start").run();
  deepEqual(fake.calls.targets, [
    {
      input: { sessionID: "ses_parent", kind: "branch" },
      options: { location: { directory: "/work" } },
    },
  ]);
  const picker = at(fake.dialogs.selectCalls, 1);
  equal(picker.title, "Select a base branch · Current branch: feature");
  equal(picker.placeholder, "Type to search branches");
  deepEqual(
    picker.entries.map((entry) => entry.title),
    ["main", "Feature-x", "release"],
  );
  deepEqual(search(picker, "FEATURE"), ["Feature-x"]);
  deepEqual(search(picker, ""), ["main", "Feature-x", "release"]);
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "baseBranch",
    branch: "release",
  });
});

await test("a detached HEAD is named in the branch picker and dismissing it returns to the presets", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.script.targets = () =>
    Promise.resolve({ currentBranch: null, branches: ["main"], commits: [] });
  fake.dialogs.selects.push(
    { pick: "Review against a base branch" },
    {},
    { pick: "Review uncommitted changes" },
  );
  await fake.command("opencode-review.start").run();
  equal(
    at(fake.dialogs.selectCalls, 1).title,
    "Select a base branch · Current branch: (detached HEAD)",
  );
  equal(at(fake.dialogs.selectCalls, 2).title, "Select a review preset");
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "uncommittedChanges",
  });
});

await test("the commit picker shows subjects only and searches by subject and hash", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  const commits = [
    { sha: "1234567890abcdef", title: "Fix the parser" },
    { sha: "fedcba0987654321", title: "Add Docs" },
  ];
  fake.script.targets = () =>
    Promise.resolve({ currentBranch: null, branches: [], commits });
  fake.dialogs.selects.push({ pick: "Review a commit" }, { pick: "Add Docs" });
  await fake.command("opencode-review.start").run();
  deepEqual(at(fake.calls.targets, 0).input, {
    sessionID: "ses_parent",
    kind: "commit",
  });
  const picker = at(fake.dialogs.selectCalls, 1);
  equal(picker.title, "Select a commit to review");
  deepEqual(picker.entries, [
    { title: "Fix the parser", description: undefined },
    { title: "Add Docs", description: undefined },
  ]);
  deepEqual(search(picker, "PARSER"), ["Fix the parser"]);
  deepEqual(search(picker, "fedcba09"), ["Add Docs"]);
  deepEqual(search(picker, "nothing"), []);
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "commit",
    sha: "fedcba0987654321",
    title: "Add Docs",
  });

  const dismissed = boot(t);
  dismissed.fake.script.targets = () =>
    Promise.resolve({ currentBranch: null, branches: [], commits });
  dismissed.fake.dialogs.selects.push({ pick: "Review a commit" }, {}, {});
  await dismissed.fake.command("opencode-review.start").run();
  equal(dismissed.fake.calls.start.length, 0);
  equal(dismissed.fake.dialogs.selectCalls.length, 3);
});

await test("a failing target lookup opens an empty picker instead of ending the flow", async (t) => {
  const { fake } = boot(t);
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.script.targets = () => Promise.reject(new Error("Not a Git repository"));
  fake.dialogs.selects.push(
    { pick: "Review against a base branch" },
    {},
    { pick: "Review a commit" },
    {},
    { pick: "Review uncommitted changes" },
  );
  await fake.command("opencode-review.start").run();
  deepEqual(fake.toasts, []);
  deepEqual(at(fake.dialogs.selectCalls, 1).entries, []);
  deepEqual(at(fake.dialogs.selectCalls, 3).entries, []);
  equal(fake.dialogs.selectCalls.length, 5);
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "uncommittedChanges",
  });
});

await test("the server asking for a picker opens it in the matching session", async (t) => {
  const { fake } = boot(t, {
    ...inSession,
    route: { type: "session", sessionID: "ses_other" },
  });
  await show(t, app(fake));
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.dialogs.selects.push({ pick: "Review uncommitted changes" });
  await fake.emit.pick({ sessionID: "ses_parent" });
  await settle();
  equal(fake.dialogs.selectCalls.length, 0);
  fake.setRoute({ type: "session", sessionID: "ses_parent" });
  await settle();
  equal(fake.dialogs.selectCalls.length, 1);
  deepEqual(at(fake.calls.start, 0).input.target, {
    type: "uncommittedChanges",
  });
  fake.setRoute({ type: "session", sessionID: "ses_other" });
  fake.setRoute({ type: "session", sessionID: "ses_parent" });
  await settle();
  equal(fake.dialogs.selectCalls.length, 1);
});

await test("a picker the server already approved opens even while the command that asked for it is pending", async (t) => {
  const { fake } = boot(t, {
    ...inSession,
    status: { ses_parent: "running" },
    pending: { ses_parent: [{}] },
  });
  await show(t, app(fake));
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => Promise.resolve(report);
  fake.dialogs.selects.push({ pick: "Review uncommitted changes" });
  await fake.emit.pick({ sessionID: "ses_parent" });
  await settle();
  deepEqual(fake.toasts, []);
  equal(fake.calls.start.length, 1);
});

await test("a picker started by the server reports its errors as toasts", async (t) => {
  const { fake } = boot(t);
  await show(t, app(fake));
  fake.script.start = () => Promise.reject(new Error("Busy parent"));
  fake.dialogs.selects.push({ pick: "Review uncommitted changes" });
  await fake.emit.pick({ sessionID: "ses_parent" });
  await settle();
  deepEqual(fake.toasts, [{ message: "Busy parent", variant: "error" }]);
});

await test("the status line restores a review that is already running or finished", async (t) => {
  const running = boot(t);
  running.fake.script.status = () =>
    Promise.resolve({ active: run, latest: null });
  const frame = await show(t, composer(running.fake, "ses_parent"));
  await settle();
  match(await frame(), /Code review started: current changes/);
  deepEqual(running.fake.calls.status[0], {
    sessionID: "ses_parent",
    options: { location: { directory: "/work" } },
  });

  const done = boot(t);
  done.fake.script.status = () =>
    Promise.resolve({ active: null, latest: report });
  const finished = await show(t, composer(done.fake, "ses_parent"));
  await settle();
  equal((await finished()).trim(), "");

  const none = boot(t);
  const quiet = await show(t, composer(none.fake, "ses_parent"));
  await settle();
  equal((await quiet()).trim(), "");

  const broken = boot(t);
  broken.fake.script.status = () => Promise.reject(new Error("No server"));
  await show(t, composer(broken.fake, "ses_parent"));
  await settle();
  deepEqual(broken.fake.toasts, [{ message: "No server", variant: "error" }]);
});

await test("review events update the status line and keep newer reports", async (t) => {
  const { fake } = boot(t);
  const frame = await show(t, composer(fake, "ses_parent"));
  await fake.emit.entered(run);
  match(await frame(), /Code review started/);
  await fake.emit.exited({
    ...report,
    turn: { id: "msg_a", status: "completed" },
  });
  match(await frame(), /Code review started/);
  await fake.emit.activity({
    sessionID: "ses_parent",
    turnID: "msg_b",
    tool: "shell",
    state: "completed",
    callID: "call_shell",
    input: { command: "git   diff\n--stat" },
  });
  match(await frame(), /shell: git diff --stat/);
  await fake.emit.exited(report);
  const done = await frame();
  equal(done.trim(), "");
  await fake.emit.entered({
    ...run,
    turn: { id: "msg_a", status: "inProgress" },
  });
  equal((await frame()).trim(), "");
  await fake.emit.exited({
    ...report,
    turn: { id: "msg_a", status: "failed" },
  });
  const panelView = await show(t, panel(fake, panelName, "ses_parent"));
  match(await panelView(), /The patch looks good\./);
  await fake.emit.entered({
    ...run,
    turn: { id: "msg_c", status: "inProgress" },
  });
  match(await frame(), /Code review started/);
});

await test("the results command opens the panel with the latest review", async (t) => {
  const { fake } = boot(t);
  const empty = await show(t, panel(fake, panelName, "ses_parent"));
  match(await empty(), /No code review results yet\./);
  fake.script.status = () => Promise.resolve({ active: null, latest: report });
  const results = fake.command("opencode-review.results");
  equal(enabled(results), true);
  await results.run();
  deepEqual(fake.panelOpens, [panelName]);
  const view = await show(t, panel(fake, panelName, "ses_parent"));
  const shown = await view();
  match(shown, />> Code review started: current changes <</);
  match(shown, /<< Code review finished >>/);
  match(shown, /The patch looks good\./);

  fake.script.status = () => Promise.resolve({ active: null, latest: null });
  await results.run();
  equal(fake.panelOpens.length, 2);
  fake.script.status = () => Promise.reject(new Error("No history"));
  await results.run();
  equal(fake.panelOpens.length, 2);
  deepEqual(fake.toasts, [{ message: "No history", variant: "error" }]);
});

await test("the results command only exists inside a session", async (t) => {
  const { fake } = boot(t, { route: { type: "home" } });
  const results = fake.command("opencode-review.results");
  equal(enabled(results), false);
  await results.run();
  deepEqual(fake.panelOpens, []);
  equal(fake.calls.status.length, 0);
  fake.setRoute({ type: "session", sessionID: "ses_parent" });
  equal(enabled(fake.command("opencode-review.results")), true);
});

await test("the panel stays empty for other panels", async (t) => {
  const { fake } = boot(t);
  const view = await show(t, panel(fake, "someone.else", "ses_parent"));
  equal((await view()).trim(), "");
});

await test("Ctrl+C interrupts only the running review of the current session", async (t) => {
  const { fake } = boot(t);
  const exit = deferred<Exited>();
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => exit.promise;
  const cancel = fake.command("opencode-review.cancel");
  equal(enabled(cancel), false);
  await cancel.run();
  equal(fake.calls.cancel.length, 0);
  const started = uncommitted(fake);
  await settle();
  const live = fake.command("opencode-review.cancel");
  equal(enabled(live), true);
  await live.run();
  deepEqual(fake.calls.cancel, [
    {
      input: { sessionID: "ses_parent", delegateSessionID: "ses_child" },
      options: { location: { directory: "/work" } },
    },
  ]);
  fake.script.cancel = () => Promise.reject(new Error("Cancel failed"));
  await live.run();
  deepEqual(fake.toasts, [{ message: "Cancel failed", variant: "error" }]);
  fake.setRoute({ type: "home" });
  await live.run();
  equal(fake.calls.cancel.length, 2);
  exit.resolve({ ...report, turn: { id: "msg_b", status: "interrupted" } });
  await started;
});

await test("Esc interrupts the running review of the current session like Ctrl+C", async (t) => {
  const { fake } = boot(t);
  const exit = deferred<Exited>();
  fake.script.start = () => Promise.resolve(run);
  fake.script.wait = () => exit.promise;
  const interrupt = fake.command("opencode-review.interrupt");
  equal(enabled(interrupt), false);
  const started = uncommitted(fake);
  await settle();
  equal(enabled(fake.command("opencode-review.interrupt")), true);
  await fake.command("opencode-review.interrupt").run();
  deepEqual(fake.calls.cancel, [
    {
      input: { sessionID: "ses_parent", delegateSessionID: "ses_child" },
      options: { location: { directory: "/work" } },
    },
  ]);
  fake.setRoute({ type: "session", sessionID: "ses_other" });
  equal(enabled(fake.command("opencode-review.interrupt")), false);
  exit.resolve({ ...report, turn: { id: "msg_b", status: "interrupted" } });
  await started;
  fake.setRoute({ type: "session", sessionID: "ses_parent" });
  equal(enabled(fake.command("opencode-review.interrupt")), false);
});

await test("stopping the plugin removes its listeners and slots", (t) => {
  const { fake, cleanup } = boot(t);
  equal(fake.listenerCount(), 5);
  cleanup();
  equal(fake.listenerCount(), 0);
  equal(fake.removedClaims.length, 3);
});
