import {
  deepEqual,
  equal,
  match,
  notEqual,
  ok,
  rejects,
} from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setup } from "../src/server.js";
import { fakeServerHost, RpcFailure, type FakeOptions } from "./server_host.js";

const reviewer = "opencode-review";
const finding = {
  title: "[P1] Keep the input",
  body: "Fixture review detail.",
  confidence_score: 0.75,
  priority: 1,
  code_location: {
    absolute_file_path: "/repo/data.txt",
    line_range: { start: 1, end: 3 },
  },
};
const output = {
  findings: [finding],
  overall_correctness: "patch is incorrect",
  overall_explanation: "Fixture review finding.",
  overall_confidence_score: 0.75,
};
const reply = `\`\`\`json\n${JSON.stringify(output)}\n\`\`\``;
const custom = { type: "custom", instructions: " Check output " } as const;
const model = { providerID: "acme", id: "gpt", variant: "high" };

function repository() {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "opencode-review-server-")),
  );
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(directory, "data.txt"), "one\n");
  git("add", "data.txt");
  git("commit", "-qm", "Baseline");
  return { directory, git };
}

async function until(done: () => boolean, what: string) {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function boot(
  t: { after: (callback: () => void) => void },
  config: Partial<FakeOptions> = {},
  prepare?: (fake: ReturnType<typeof fakeServerHost>) => void,
) {
  const repo = repository();
  const fake = fakeServerHost({
    directory: repo.directory,
    existingAgents: new Map([
      [
        "build",
        {
          permissions: [
            { action: "fixture_lookup", resource: "*", effect: "allow" },
          ],
        },
      ],
    ]),
    ...config,
  });
  fake.addSession({
    id: "ses_parent",
    agent: "build",
    model,
    permissions: [{ action: "read", resource: "*.md", effect: "deny" }],
  });
  prepare?.(fake);
  const cleanup = await setup(fake.host);
  t.after(() => {
    cleanup();
    rmSync(repo.directory, { recursive: true, force: true });
  });
  return { ...repo, fake, rpc: fake.rpc(), cleanup };
}

function failure(
  promise: Promise<unknown>,
  message: RegExp,
  type: "invalid_request" | "internal" = "invalid_request",
) {
  return rejects(promise, (error: unknown) => {
    ok(error instanceof RpcFailure, String(error));
    equal(error.type, type);
    match(error.message, message);
    return true;
  });
}

await test("setup rejects a review model that cannot work and ignores removed options", async () => {
  const repo = repository();
  try {
    for (const options of [{ review_model: "reviewer" }, { review_model: 5 }]) {
      await rejects(
        setup(fakeServerHost({ directory: repo.directory, options }).host),
        /review_model must use/,
      );
    }
    const accepted = fakeServerHost({
      directory: repo.directory,
      options: {
        review_model: "fixture/reviewer#high",
        review_tools: ["anything"],
      },
    });
    const stop = await setup(accepted.host);
    stop();
  } finally {
    rmSync(repo.directory, { recursive: true, force: true });
  }
});

await test("the hidden reviewer agent keeps the rubric as its system prompt and the default rules", async (t) => {
  const { fake } = await boot(t);
  const agent = fake.agents.get(reviewer);
  ok(agent);
  equal(agent.hidden, true);
  equal(agent.mode, "subagent");
  equal(agent.description, "Review changes and report actionable findings");
  match(agent.system ?? "", /review/i);
  deepEqual(agent.permissions, [
    { action: "*", resource: "*", effect: "allow" },
    { action: "bash", resource: "*", effect: "ask" },
  ]);
});

await test("the reviewer is offered the parent's tools except web, subagent, todo and question tools", async (t) => {
  const { fake } = await boot(t);
  const available = [
    "shell",
    "edit",
    "write",
    "patch",
    "read",
    "glob",
    "grep",
    "skill",
    "webfetch",
    "websearch",
    "subagent",
    "todowrite",
    "question",
    "opencode_session_interrupt",
    "opencode_read_mcp_resource",
    "server_lookup",
    "fixture_plugin_tool",
  ];
  deepEqual(fake.hooks.context(reviewer, available), [
    "shell",
    "edit",
    "write",
    "patch",
    "read",
    "glob",
    "grep",
    "skill",
    "opencode_read_mcp_resource",
    "server_lookup",
    "fixture_plugin_tool",
  ]);
  deepEqual(fake.hooks.context("build", available), available);
});

await test("review permissions never ask and use the reference refusal texts", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const decide = (
    action: string,
    effect: "ask" | "allow" | "deny",
    sessionID = run.delegateSessionID,
    agent: string | null = reviewer,
  ) =>
    fake.hooks.permission({
      sessionID,
      ...(agent === null ? {} : { agent }),
      action,
      effect,
    });
  const shell = "approval policy is Never; reject command";
  const mcp = "MCP tool call requires approval, but approval policy is never";
  const patch =
    "patch rejected: writing outside of the project; rejected by user approval settings";
  deepEqual(decide("shell", "ask"), { effect: "deny", message: shell });
  deepEqual(decide("external_directory", "ask"), {
    effect: "deny",
    message: shell,
  });
  deepEqual(decide("read", "ask"), { effect: "deny", message: shell });
  deepEqual(decide("edit", "ask"), { effect: "deny", message: patch });
  deepEqual(decide("server_lookup", "ask"), { effect: "deny", message: mcp });
  deepEqual(decide("shell", "allow"), { effect: "allow", message: undefined });
  deepEqual(decide("edit", "allow"), { effect: "allow", message: undefined });
  deepEqual(decide("server_lookup", "allow"), {
    effect: "allow",
    message: undefined,
  });
  for (const action of ["websearch", "webfetch", "subagent", "question"]) {
    deepEqual(decide(action, "allow"), {
      effect: "deny",
      message: `${action} is not available during /review`,
    });
  }
  deepEqual(decide("shell", "ask", "ses_other", reviewer), {
    effect: "deny",
    message: shell,
  });
  deepEqual(decide("shell", "ask", "ses_parent", "build"), {
    effect: "ask",
    message: undefined,
  });
  equal(decide("edit", "ask", run.delegateSessionID, null).effect, "deny");
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
  equal(decide("edit", "ask", run.delegateSessionID, null).effect, "ask");
});

await test("a started review runs in an archived child session and stores its report", async (t) => {
  const { fake, rpc } = await boot(t);
  fake.find("ses_parent").instructions.set("project", "Use tabs.");
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  equal(run.sessionID, "ses_parent");
  equal(run.reviewThreadId, "ses_parent");
  equal(run.delegateSessionID, "ses_child_1");
  equal(run.turn.status, "inProgress");
  deepEqual(run.target, { type: "custom", instructions: "Check output" });
  equal(run.user_facing_hint, "Check output");
  equal(run.directory, fake.host.location.directory);
  deepEqual(fake.created, [
    {
      title: "Code review: Check output",
      location: { directory: fake.host.location.directory },
      agent: reviewer,
      model,
      permissions: [
        { action: "fixture_lookup", resource: "*", effect: "allow" },
        { action: "read", resource: "*.md", effect: "deny" },
        ...[
          "websearch",
          "webfetch",
          "subagent",
          "todowrite",
          "question",
          "opencode_session_interrupt",
        ].map((action) => ({ action, resource: "*", effect: "deny" })),
      ],
      metadata: { source: reviewer, reviewParentID: "ses_parent" },
    },
  ]);
  const child = fake.find("ses_child_1");
  equal(child.archived, true);
  deepEqual([...child.instructions], [["project", "Use tabs."]]);
  deepEqual(fake.prompts, [
    { sessionID: "ses_child_1", id: run.turn.id, text: "Check output" },
  ]);
  const recorded = { ...run, turn: { id: run.turn.id, status: "inProgress" } };
  deepEqual(run.turn.items, [
    {
      type: "userMessage",
      id: run.turn.id,
      content: [{ type: "text", text: "Check output" }],
    },
  ]);
  deepEqual(fake.emitted, [{ name: "entered", data: recorded }]);
  deepEqual(fake.storage.get("active/ses_parent"), recorded);
  const pending = await rpc.status({ sessionID: "ses_parent" });
  deepEqual(pending, { active: recorded, latest: null });

  fake.finish("ses_child_1", "succeeded", reply);
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(report.turn.status, "completed");
  deepEqual(report.review_output, output);
  match(report.text, /^Fixture review finding\./);
  match(report.text, /- \[P1\] Keep the input — \/repo\/data\.txt:1-3/);
  match(report.text, / {2}Fixture review detail\./);
  equal(report.review, report.text);
  equal(report.delegateSessionID, "ses_child_1");

  equal(fake.storage.has("active/ses_parent"), false);
  deepEqual(fake.storage.get("latest/ses_parent"), report);
  deepEqual(fake.storage.get(`exit/${run.turn.id}`), report);
  deepEqual(fake.storage.get("exit/ses_child_1"), report);
  equal(fake.synthetics.length, 1);
  const [handoff] = fake.synthetics;
  ok(handoff);
  equal(handoff.sessionID, "ses_parent");
  equal(handoff.delivery, "steer");
  equal(handoff.resume, false);
  equal(
    handoff.description,
    `>> Code review started: Check output <<\n\n<< Code review finished >>\n\n${report.text}`,
  );
  deepEqual(handoff.metadata, { source: reviewer, review: report });
  match(handoff.text, /Fixture review finding\./);
  equal(fake.emitted.at(-1)?.name, "exited");
  deepEqual(fake.emitted.at(-1)?.data, report);
  deepEqual(await rpc.status({ sessionID: "ses_parent" }), {
    active: null,
    latest: report,
  });
  deepEqual(
    await rpc.wait({ sessionID: "ses_parent", reviewThreadId: "ses_child_1" }),
    report,
  );
  deepEqual(await rpc.wait({ sessionID: "ses_parent" }), report);
  await rejects(
    rpc.wait({ sessionID: "ses_parent", turnID: "msg_unknown" }),
    /Review not found/,
  );
});

await test("each review target becomes the matching reviewer prompt and title", async (t) => {
  const { fake, rpc, git } = await boot(t);
  git("checkout", "-q", "-b", "topic");
  writeFileSync(join(fake.host.location.directory, "data.txt"), "two\n");
  git("commit", "-qam", "Topic change");
  const base = git("rev-parse", "main");
  const head = git("rev-parse", "HEAD");
  const finishNext = async (
    target: Parameters<typeof rpc.start>[0]["target"],
  ) => {
    const run = await rpc.start({ sessionID: "ses_parent", target });
    fake.finish(run.delegateSessionID, "succeeded", reply);
    await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
    return run;
  };
  const branch = await finishNext({ type: "baseBranch", branch: " main " });
  equal(branch.user_facing_hint, "changes against 'main'");
  match(fake.prompts.at(-1)?.text ?? "", new RegExp(base));
  const missing = await finishNext({ type: "baseBranch", branch: "nowhere" });
  equal(missing.user_facing_hint, "changes against 'nowhere'");
  match(fake.prompts.at(-1)?.text ?? "", /nowhere/);
  equal((fake.prompts.at(-1)?.text ?? "").includes(base), false);
  const uncommitted = await finishNext({ type: "uncommittedChanges" });
  equal(uncommitted.user_facing_hint, "current changes");
  const commit = await finishNext({
    type: "commit",
    sha: head,
    title: " Topic ",
  });
  equal(commit.user_facing_hint, `commit ${head.slice(0, 7)}: Topic`);
  match(
    fake.prompts.at(-1)?.text ?? "",
    new RegExp(`${head}.*Topic|Topic.*${head}`, "s"),
  );
  const untitled = await finishNext({ type: "commit", sha: head });
  equal(untitled.user_facing_hint, `commit ${head.slice(0, 7)}`);
  equal(fake.created.at(-1)?.title, `Code review: commit ${head.slice(0, 7)}`);
  const hinted = await rpc.start({
    sessionID: "ses_parent",
    target: { type: "uncommittedChanges" },
    user_facing_hint: "My hint",
  });
  equal(hinted.user_facing_hint, "My hint");
  fake.finish(hinted.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: hinted.turn.id });
});

await test("a review inherits the parent model, a chosen model, or the configured one", async (t) => {
  const inherit = await boot(t);
  const first = await inherit.rpc.start({
    sessionID: "ses_parent",
    target: custom,
    model: { providerID: "anthropic", id: "claude", variant: "fast" },
  });
  deepEqual(inherit.fake.created[0]?.model, {
    providerID: "anthropic",
    id: "claude",
    variant: "fast",
  });
  inherit.fake.finish(first.delegateSessionID, "succeeded", reply);
  await inherit.rpc.wait({ sessionID: "ses_parent", turnID: first.turn.id });
  const bare = inherit.fake.addSession({
    id: "ses_bare",
    model: { providerID: "acme", id: "gpt" },
  });
  const second = await inherit.rpc.start({
    sessionID: bare.id,
    target: custom,
  });
  deepEqual(inherit.fake.created[1]?.model, {
    providerID: "acme",
    id: "gpt",
  });
  inherit.fake.finish(second.delegateSessionID, "succeeded", reply);
  await inherit.rpc.wait({ sessionID: bare.id, turnID: second.turn.id });
  const modelless = inherit.fake.addSession({ id: "ses_none" });
  const third = await inherit.rpc.start({
    sessionID: modelless.id,
    target: custom,
  });
  equal(inherit.fake.created[2]?.model, undefined);
  inherit.fake.finish(third.delegateSessionID, "succeeded", reply);
  await inherit.rpc.wait({ sessionID: modelless.id, turnID: third.turn.id });

  const enabled = (id: string, variants: string[], on = true) => ({
    providerID: "fixture",
    id,
    enabled: on,
    variants: variants.map((variant) => ({ id: variant })),
  });
  const configured = await boot(t, {
    options: { review_model: "fixture/reviewer" },
    models: [
      enabled("reviewer", ["low", "medium", "max"]),
      enabled("off", [], false),
    ],
  });
  const kept = await configured.rpc.start({
    sessionID: "ses_parent",
    target: custom,
    model: { providerID: "acme", id: "gpt", variant: "medium" },
  });
  deepEqual(configured.fake.created[0]?.model, {
    providerID: "fixture",
    id: "reviewer",
    variant: "medium",
  });
  configured.fake.finish(kept.delegateSessionID, "succeeded", reply);
  await configured.rpc.wait({ sessionID: "ses_parent", turnID: kept.turn.id });
  const fallback = await configured.rpc.start({
    sessionID: "ses_parent",
    target: custom,
  });
  deepEqual(configured.fake.created[1]?.model, {
    providerID: "fixture",
    id: "reviewer",
    variant: "medium",
  });
  configured.fake.finish(fallback.delegateSessionID, "succeeded", reply);
  await configured.rpc.wait({
    sessionID: "ses_parent",
    turnID: fallback.turn.id,
  });
  const empty = configured.fake.addSession({
    id: "ses_empty",
    model: { providerID: "acme", id: "gpt", variant: "" },
  });
  const plain = await configured.rpc.start({
    sessionID: empty.id,
    target: custom,
  });
  deepEqual(configured.fake.created[2]?.model, {
    providerID: "fixture",
    id: "reviewer",
    variant: "",
  });
  configured.fake.finish(plain.delegateSessionID, "succeeded", reply);
  await configured.rpc.wait({ sessionID: empty.id, turnID: plain.turn.id });
  const unset = configured.fake.addSession({ id: "ses_unset" });
  const last = await configured.rpc.start({
    sessionID: unset.id,
    target: custom,
  });
  deepEqual(configured.fake.created[3]?.model, {
    providerID: "fixture",
    id: "reviewer",
  });
  configured.fake.finish(last.delegateSessionID, "succeeded", reply);
  await configured.rpc.wait({ sessionID: unset.id, turnID: last.turn.id });
});

await test("a configured review model must be enabled and offer the requested variant", async (t) => {
  const models = [
    {
      providerID: "fixture",
      id: "reviewer",
      enabled: true,
      variants: [{ id: "low" }],
    },
    { providerID: "fixture", id: "off", enabled: false, variants: [] },
  ];
  const missing = await boot(t, {
    options: { review_model: "fixture/absent" },
    models,
  });
  await failure(
    missing.rpc.start({ sessionID: "ses_parent", target: custom }),
    /Review model is unavailable: fixture\/absent/,
    "internal",
  );
  const disabled = await boot(t, {
    options: { review_model: "fixture/off" },
    models,
  });
  await failure(
    disabled.rpc.start({ sessionID: "ses_parent", target: custom }),
    /Review model is unavailable: fixture\/off/,
    "internal",
  );
  const variant = await boot(t, {
    options: { review_model: "fixture/reviewer#ultra" },
    models,
  });
  await failure(
    variant.rpc.start({ sessionID: "ses_parent", target: custom }),
    /Review model variant is unavailable: fixture\/reviewer#ultra/,
    "internal",
  );
  equal(variant.fake.created.length, 0);
});

await test("start refuses invalid targets, other locations and unknown sessions", async (t) => {
  const { fake, rpc } = await boot(t);
  await failure(
    rpc.start({
      sessionID: "ses_parent",
      target: { type: "baseBranch", branch: " " },
    }),
    /branch must not be empty/,
  );
  fake.addSession({ id: "ses_elsewhere", directory: "/somewhere/else" });
  await failure(
    rpc.start({ sessionID: "ses_elsewhere", target: custom }),
    /Use the parent session's location/,
  );
  await failure(
    rpc.start({ sessionID: "ses_unknown", target: custom }),
    /session not found: ses_unknown/,
  );
  const aborted = AbortSignal.abort(new Error("The request was cancelled"));
  await failure(
    rpc.start({ sessionID: "ses_parent", target: custom }, aborted),
    /failed to start review: The request was cancelled/,
    "internal",
  );
  equal(fake.created.length, 0);
});

await test("start interrupts a busy parent turn and waits for it to go idle", async (t) => {
  const { fake, rpc } = await boot(t);
  fake.addSession({ id: "ses_busy", busy: 20, idle: 10 });
  const run = await rpc.start({ sessionID: "ses_busy", target: custom });
  deepEqual(fake.interrupts, [{ sessionID: "ses_busy", resume: false }]);
  deepEqual(fake.control.waitCalls.slice(0, 1), ["ses_busy"]);
  equal(fake.created.length, 1);
  fake.addSession({ id: "ses_idle", busy: 10, idle: 20 });
  const idle = await rpc.start({ sessionID: "ses_idle", target: custom });
  equal(fake.interrupts.length, 1);
  fake.finish(run.delegateSessionID, "succeeded", reply);
  fake.finish(idle.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_busy", turnID: run.turn.id });
  await rpc.wait({ sessionID: "ses_idle", turnID: idle.turn.id });
});

await test("a new review replaces the running one, which ends as interrupted", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const next = await rpc.start({ sessionID: "ses_parent", target: custom });
  notEqual(next.turn.id, run.turn.id);
  equal(fake.created.length, 2);
  deepEqual(fake.interrupts, [
    { sessionID: run.delegateSessionID, resume: false },
  ]);
  const replaced = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(replaced.turn.status, "interrupted");
  equal(
    (await rpc.status({ sessionID: "ses_parent" })).active?.delegateSessionID,
    next.delegateSessionID,
  );
  fake.finish(next.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: next.turn.id });
});

await test("a reviewer that cannot start ends as an interrupted review", async (t) => {
  const { fake, rpc } = await boot(t);
  fake.control.failPrompt = new Error("The model is down");
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(report.turn.status, "interrupted");
  equal(report.error, "The model is down");
  equal(report.review, "Reviewer failed to output a response.");
  match(report.text, /Review was interrupted/);
  await until(
    () => fake.emitted.some((event) => event.name === "exited"),
    "the exit event",
  );
  deepEqual(fake.removed, ["ses_child_1"]);
  equal(fake.storage.has("active/ses_parent"), false);
  equal(fake.synthetics.length, 1);
  equal(fake.emitted.at(-1)?.name, "exited");
  fake.control.failPrompt = undefined;
  const next = await rpc.start({ sessionID: "ses_parent", target: custom });
  equal(next.delegateSessionID, "ses_child_2");
  fake.finish(next.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: next.turn.id });
});

await test("while a review is starting, other starts queue behind it and replace it", async (t) => {
  const { fake, rpc } = await boot(t);
  let open: () => void = () => undefined;
  fake.control.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const first = rpc.start({ sessionID: "ses_parent", target: custom });
  const held = fake.hooks.prompt("ses_parent");
  const second = rpc.start({ sessionID: "ses_parent", target: custom });
  await failure(
    rpc.cancel({ sessionID: "ses_parent" }),
    /no active turn to interrupt/,
  );
  deepEqual(await rpc.status({ sessionID: "ses_parent" }), {
    active: null,
    latest: null,
  });
  const command = fake.commands.get("review");
  ok(command);
  await rejects(
    command.execute({
      sessionID: "ses_parent",
      prompt: { text: "" },
      delivery: "steer",
    }),
    /^Error: '\/review' is disabled while a task is in progress\.$/,
  );
  open();
  const run = await first;
  const replacement = await second;
  equal(fake.created.length, 2);
  equal(
    (await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id })).turn
      .status,
    "interrupted",
  );
  fake.finish(replacement.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: replacement.turn.id });
  await held;
});

await test("a prompt sent during a review waits for the review to end and warns about steering", async (t) => {
  const { fake, rpc } = await boot(t);
  await fake.hooks.prompt("ses_parent");
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  let delivered = false;
  const prompt = fake.hooks.prompt("ses_parent").then(() => {
    delivered = true;
  });
  await fake.hooks.prompt("ses_other");
  await until(
    () => fake.emitted.some((event) => event.name === "queued"),
    "the held-prompt notice",
  );
  deepEqual(fake.emitted.find((event) => event.name === "queued")?.data, {
    sessionID: "ses_parent",
    message:
      "Steer messages aren't supported during /review. Press Ctrl+C now to cancel the review.",
  });
  for (let tick = 0; tick < 10; tick += 1)
    await new Promise((resolve) => setImmediate(resolve));
  equal(delivered, false);
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await prompt;
  equal(delivered, true);
  equal(fake.synthetics.length, 1);
  equal(fake.storage.has("active/ses_parent"), false);
  await fake.hooks.prompt("ses_parent");
});

await test("a prompt sent while a review is starting is released after the replacement ends", async (t) => {
  const { fake, rpc } = await boot(t);
  let open: () => void = () => undefined;
  fake.control.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const starting = rpc.start({ sessionID: "ses_parent", target: custom });
  const prompt = fake.hooks.prompt("ses_parent");
  open();
  const run = await starting;
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await prompt;
  equal(fake.storage.has("active/ses_parent"), false);
});

await test("cancel interrupts the reviewer and reports an interrupted review", async (t) => {
  const { fake, rpc } = await boot(t);
  await failure(
    rpc.cancel({ sessionID: "ses_parent" }),
    /^no active turn to interrupt$/,
  );
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  await failure(
    rpc.cancel({ sessionID: "ses_parent", delegateSessionID: "ses_x" }),
    new RegExp(
      `^expected active turn id ${run.delegateSessionID} but found ses_x$`,
    ),
  );
  deepEqual(fake.interrupts, []);
  deepEqual(
    await rpc.cancel({
      sessionID: "ses_parent",
      delegateSessionID: run.delegateSessionID,
    }),
    { interrupted: true },
  );
  deepEqual(fake.interrupts, [
    { sessionID: run.delegateSessionID, resume: false },
  ]);
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(report.turn.status, "interrupted");
  equal(report.review_output, null);
  equal(report.review, "Reviewer failed to output a response.");
  match(report.text, /Review was interrupted/);
  deepEqual(fake.storage.get("latest/ses_parent"), report);
});

await test("every method reports an unknown session as an invalid request", async (t) => {
  const { rpc } = await boot(t);
  const missing = /^session not found: ses_unknown$/;
  await failure(rpc.cancel({ sessionID: "ses_unknown" }), missing);
  await failure(rpc.status({ sessionID: "ses_unknown" }), missing);
  await failure(
    rpc.wait({ sessionID: "ses_unknown", turnID: "msg_x" }),
    missing,
  );
  await failure(
    rpc.targets({ sessionID: "ses_unknown", kind: "branch" }),
    missing,
  );
  await failure(
    rpc.progress({ sessionID: "ses_unknown", turnID: "msg_x" }),
    missing,
  );
  await failure(
    rpc.start({ sessionID: "ses_unknown", target: custom }),
    missing,
  );
  await failure(
    rpc.wait({ sessionID: "ses_parent", turnID: "msg_x" }),
    /^Review not found$/,
  );
});

await test("a failed or silent reviewer is reported as such", async (t) => {
  const { fake, rpc } = await boot(t);
  const failed = await rpc.start({ sessionID: "ses_parent", target: custom });
  fake.find(failed.delegateSessionID).messages.push(
    {
      type: "assistant",
      finish: "stop",
      content: [{ type: "text", text: reply }],
    },
    { type: "idle", outcome: "failed", error: { message: "Provider down" } },
  );
  fake.finish(failed.delegateSessionID, "failed");
  const failedReport = await rpc.wait({
    sessionID: "ses_parent",
    turnID: failed.turn.id,
  });
  equal(failedReport.turn.status, "failed");
  equal(failedReport.error, "Provider down");
  equal(failedReport.review_output, null);
  equal(failedReport.review, "Reviewer failed to output a response.");
  match(failedReport.text, /Review was interrupted/);
  match(fake.synthetics.at(-1)?.text ?? "", /interrupted/);

  const unexplained = await rpc.start({
    sessionID: "ses_parent",
    target: custom,
  });
  fake.finish(unexplained.delegateSessionID, "failed");
  const unexplainedReport = await rpc.wait({
    sessionID: "ses_parent",
    turnID: unexplained.turn.id,
  });
  equal(unexplainedReport.error, "The reviewer failed.");

  const silent = await rpc.start({ sessionID: "ses_parent", target: custom });
  fake.finish(silent.delegateSessionID, "succeeded");
  const silentReport = await rpc.wait({
    sessionID: "ses_parent",
    turnID: silent.turn.id,
  });
  equal(silentReport.turn.status, "completed");
  equal(silentReport.review_output, null);
  equal(silentReport.review, "Reviewer failed to output a response.");
  match(silentReport.text, /Review was interrupted/);
  equal(silentReport.error, undefined);
  match(fake.synthetics.at(-1)?.text ?? "", /interrupted/);

  const prose = await rpc.start({ sessionID: "ses_parent", target: custom });
  const child = fake.find(prose.delegateSessionID);
  child.messages.push(
    { type: "user" },
    {
      type: "assistant",
      finish: "stop",
      content: [
        { type: "reasoning" },
        { type: "text", text: "The patch looks " },
        { type: "text", text: "fine." },
      ],
    },
    {
      type: "assistant",
      finish: "tool-calls",
      content: [{ type: "text", text: "ignored" }],
    },
    { type: "assistant", content: [{ type: "text", text: "unfinished" }] },
    { type: "assistant", finish: "stop", content: [{ type: "tool" }] },
  );
  fake.finish(prose.delegateSessionID, "succeeded");
  const proseReport = await rpc.wait({
    sessionID: "ses_parent",
    turnID: prose.turn.id,
  });
  equal(
    proseReport.review_output?.overall_explanation,
    "The patch looks fine.",
  );
  equal(proseReport.text, "The patch looks fine.");
});

await test("a reviewer session that disappears is reported as interrupted", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  fake.vanish(run.delegateSessionID);
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(report.turn.status, "interrupted");
  deepEqual(await rpc.status({ sessionID: "ses_parent" }), {
    active: null,
    latest: report,
  });
});

await test("a parent that vanished mid-review gets a report but no stored handoff", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const gone = Object.assign(new Error("gone"), {
    _tag: "Session.NotFoundError",
  });
  fake.control.failSynthetic = gone;
  fake.finish(run.delegateSessionID, "succeeded", reply);
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(report.turn.status, "completed");
  equal(fake.storage.has("latest/ses_parent"), false);
  equal(fake.storage.has(`exit/${run.turn.id}`), false);
  equal(fake.emitted.at(-1)?.name, "exited");
});

await test("a wait failure frees the session and is logged", async (t) => {
  const logged = mock.method(console, "error", () => undefined);
  t.after(() => {
    logged.mock.restore();
  });
  const { fake, rpc } = await boot(t);
  fake.control.failWait = new Error("The server stopped");
  await rpc.start({ sessionID: "ses_parent", target: custom });
  await until(() => logged.mock.callCount() > 0, "the failure log");
  equal(logged.mock.calls[0]?.arguments[0], "Could not finish /review:");
  deepEqual(await rpc.status({ sessionID: "ses_parent" }), {
    active: null,
    latest: null,
  });
});

await test("ephemeral reviews leave no stored report and drop the in-memory one with the session", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({
    sessionID: "ses_parent",
    target: custom,
    ephemeral: true,
  });
  equal(run.ephemeral, true);
  fake.finish(run.delegateSessionID, "succeeded", reply);
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  deepEqual(fake.removed, [run.delegateSessionID]);
  deepEqual(fake.synthetics, []);
  equal(fake.storage.has("latest/ses_parent"), false);
  deepEqual((await rpc.status({ sessionID: "ses_parent" })).latest, report);
  deepEqual(await rpc.wait({ sessionID: "ses_parent" }), report);
  deepEqual(
    await rpc.wait({
      sessionID: "ses_parent",
      reviewThreadId: run.delegateSessionID,
    }),
    report,
  );
  fake.push({ type: "session.deleted", data: { sessionID: "ses_parent" } });
  let latest = (await rpc.status({ sessionID: "ses_parent" })).latest;
  for (let tries = 0; latest !== null && tries < 50; tries += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    latest = (await rpc.status({ sessionID: "ses_parent" })).latest;
  }
  equal(latest, null);
  const again = await rpc.start({
    sessionID: "ses_parent",
    target: custom,
    ephemeral: true,
  });
  fake.vanish(again.delegateSessionID);
  const second = await rpc.wait({
    sessionID: "ses_parent",
    turnID: again.turn.id,
  });
  equal(second.turn.status, "interrupted");
});

await test("reviewer tool activity is published for the running review only", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const activity = () =>
    fake.emitted
      .filter((event) => event.name === "activity")
      .map((event) => event.data);
  const delegate = run.delegateSessionID;
  const named = (sessionID: string, id: string, name: string) => {
    fake.push({
      type: "session.tool.input.started",
      data: { sessionID, id, name },
    });
  };
  named("ses_unrelated", "call_0", "read");
  named(delegate, "call_1", "grep");
  fake.push({
    type: "session.tool.called",
    data: { sessionID: delegate, id: "call_1", input: { pattern: "x" } },
  });
  fake.push({
    type: "session.tool.success",
    data: {
      sessionID: delegate,
      id: "call_1",
      content: [{ type: "text", text: "a.ts:1" }],
    },
  });
  named(delegate, "call_2", "read");
  fake.push({
    type: "session.tool.called",
    data: { sessionID: delegate, id: "call_2", input: { path: "/x" } },
  });
  fake.push({
    type: "session.tool.failed",
    data: { sessionID: delegate, id: "call_2", error: { message: "no file" } },
  });
  fake.push({
    type: "session.tool.success",
    data: { sessionID: delegate, id: "call_unknown" },
  });
  await until(() => activity().length >= 4, "the activity events");
  const base = { sessionID: "ses_parent", turnID: run.turn.id };
  deepEqual(activity(), [
    {
      ...base,
      callID: "call_1",
      tool: "grep",
      state: "started",
      input: { pattern: "x" },
    },
    {
      ...base,
      callID: "call_1",
      tool: "grep",
      state: "completed",
      input: { pattern: "x" },
    },
    {
      ...base,
      callID: "call_2",
      tool: "read",
      state: "started",
      input: { path: "/x" },
    },
    {
      ...base,
      callID: "call_2",
      tool: "read",
      state: "failed",
      input: { path: "/x" },
    },
  ]);
  const progress = await rpc.progress({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  deepEqual(
    progress.events.map(({ seq, callID, tool, state }) => ({
      seq,
      callID,
      tool,
      state,
    })),
    [
      { seq: 1, callID: "call_1", tool: "grep", state: "started" },
      { seq: 2, callID: "call_1", tool: "grep", state: "completed" },
      { seq: 3, callID: "call_2", tool: "read", state: "started" },
      { seq: 4, callID: "call_2", tool: "read", state: "failed" },
    ],
  );
  const completed = progress.events[1];
  const failed = progress.events[3];
  ok(completed && failed);
  equal(completed.output, "a.ts:1");
  deepEqual(completed.input, { pattern: "x" });
  equal(failed.error, "no file");
  ok(typeof completed.endedAt === "number");
  equal(progress.cursor, 4);
  equal(progress.done, false);
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
});

await test("progress long-polls from a cursor until the review exits", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const waiting = rpc.progress({
    sessionID: "ses_parent",
    turnID: run.turn.id,
    after: 0,
  });
  fake.push({
    type: "session.tool.input.started",
    data: { sessionID: run.delegateSessionID, id: "call_1", name: "shell" },
  });
  fake.push({
    type: "session.tool.called",
    data: {
      sessionID: run.delegateSessionID,
      id: "call_1",
      input: { command: "git status" },
    },
  });
  const first = await waiting;
  equal(first.events.length, 1);
  equal(first.events[0]?.state, "started");
  equal(first.done, false);
  const next = rpc.progress({
    sessionID: "ses_parent",
    turnID: run.turn.id,
    after: first.cursor,
  });
  fake.finish(run.delegateSessionID, "succeeded", reply);
  deepEqual(await next, { events: [], cursor: first.cursor, done: true });
  await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
  const after = await rpc.progress({
    sessionID: "ses_parent",
    turnID: run.turn.id,
    after: 0,
  });
  equal(after.done, true);
  equal(after.events.length, 1);
  await failure(
    rpc.progress({ sessionID: "ses_parent", turnID: "msg_unknown" }),
    /Review not found/,
  );
  await failure(
    rpc.progress({ sessionID: "ses_missing", turnID: run.turn.id }),
    /session not found: ses_missing/,
  );
});

await test("progress ends the poll when the caller gives up and keeps a bounded log", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  const controller = new AbortController();
  const waiting = rpc.progress(
    { sessionID: "ses_parent", turnID: run.turn.id },
    controller.signal,
  );
  controller.abort();
  deepEqual(await waiting, { events: [], cursor: 0, done: false });
  for (let index = 0; index < 1100; index += 1) {
    const id = `call_${String(index)}`;
    fake.push({
      type: "session.tool.input.started",
      data: { sessionID: run.delegateSessionID, id, name: "read" },
    });
    fake.push({
      type: "session.tool.called",
      data: { sessionID: run.delegateSessionID, id, input: {} },
    });
  }
  await until(
    () =>
      fake.emitted.filter((event) => event.name === "activity").length >= 1100,
    "the activity events",
  );
  const log = await rpc.progress({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  equal(log.events.length, 1000);
  equal(log.cursor, 1100);
  equal(log.events[0]?.seq, 101);
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
});

await test("reviews left running by a previous server are picked up at startup", async (t) => {
  const repo = repository();
  const run = {
    sessionID: "ses_parent",
    reviewThreadId: "ses_parent",
    delegateSessionID: "ses_leftover",
    turn: { id: "msg_leftover", status: "inProgress" },
    target: { type: "uncommittedChanges" },
    user_facing_hint: "current changes",
    directory: repo.directory,
  };
  const elsewhere = { ...run, sessionID: "ses_other", directory: "/other" };
  const fake = fakeServerHost({ directory: repo.directory });
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_leftover" });
  fake.storage.set("active/ses_parent", run);
  fake.storage.set("active/ses_other", elsewhere);
  fake.storage.set("active/ses_garbage", { nothing: "useful" });
  const stop = await setup(fake.host);
  t.after(() => {
    stop();
    rmSync(repo.directory, { recursive: true, force: true });
  });
  fake.finish("ses_leftover", "succeeded", reply);
  await until(
    () => fake.emitted.some((event) => event.name === "exited"),
    "the recovered review to finish",
  );
  const [exited] = fake.emitted;
  equal(exited?.name, "exited");
  equal(fake.storage.has("active/ses_parent"), false);
  deepEqual(fake.storage.get("active/ses_other"), elsewhere);
  const report = fake.storage.get("latest/ses_parent");
  ok(report !== undefined && typeof report === "object");
  equal(fake.synthetics.length, 1);
});

await test("review records from older versions are still understood", async (t) => {
  const { fake, rpc } = await boot(t);
  const legacy = {
    sessionID: "ses_parent",
    reviewThreadId: "ses_old_child",
    turn: { id: "msg_old", status: "completed" },
    target: { type: "uncommittedChanges" },
    user_facing_hint: "current changes",
    review_output: output,
    text: "Old review text.",
  };
  fake.storage.set("latest/ses_parent", legacy);
  const done = (await rpc.status({ sessionID: "ses_parent" })).latest;
  ok(done);
  equal(done.turn.status, "completed");
  equal(done.delegateSessionID, "ses_old_child");
  equal(done.reviewThreadId, "ses_parent");
  equal(done.review, "Old review text.");
  deepEqual(done.review_output, output);

  fake.storage.set("latest/ses_parent", {
    ...legacy,
    review_output: null,
    text: "Interrupted text.",
  });
  const cut = (await rpc.status({ sessionID: "ses_parent" })).latest;
  ok(cut);
  equal(cut.turn.status, "interrupted");
  equal(cut.review, "Reviewer failed to output a response.");
  equal(cut.text, "Interrupted text.");

  fake.storage.set("latest/ses_parent", {
    ...legacy,
    review_output: { findings: "invalid" },
  });
  const odd = (await rpc.status({ sessionID: "ses_parent" })).latest;
  equal(odd?.review_output, null);

  fake.storage.set("latest/ses_parent", { sessionID: "ses_parent", turn: 1 });
  equal((await rpc.status({ sessionID: "ses_parent" })).latest, null);
  fake.storage.set("latest/ses_parent", "garbage");
  equal((await rpc.status({ sessionID: "ses_parent" })).latest, null);
  fake.storage.set("latest/ses_parent", {
    sessionID: "ses_parent",
    turn: { id: "msg_old" },
    reviewThreadId: "ses_old_child",
    target: { type: "uncommittedChanges" },
    user_facing_hint: "current changes",
  });
  equal((await rpc.status({ sessionID: "ses_parent" })).latest, null);

  fake.storage.set("active/ses_parent", {
    sessionID: "ses_parent",
    reviewThreadId: "ses_old_child",
    turn: { id: "msg_old", status: "inProgress" },
    target: { type: "uncommittedChanges" },
    user_facing_hint: "current changes",
  });
  fake.addSession({ id: "ses_old_child" });
  const active = (await rpc.status({ sessionID: "ses_parent" })).active;
  ok(active);
  equal(active.delegateSessionID, "ses_old_child");
  equal(active.reviewThreadId, "ses_parent");
  fake.finish("ses_old_child", "interrupted");
  await rpc.wait({ sessionID: "ses_parent", turnID: "msg_old" });
});

await test("a forked session shows the review recorded in its history", async (t) => {
  const { fake, rpc } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  fake.finish(run.delegateSessionID, "succeeded", reply);
  const report = await rpc.wait({
    sessionID: "ses_parent",
    turnID: run.turn.id,
  });
  const recorded = fake.synthetics[0]?.metadata;
  const fork = fake.addSession({ id: "ses_fork" });
  fork.messages.push(
    { type: "user" },
    { type: "synthetic", metadata: { source: "someone-else", review: {} } },
    { type: "synthetic" },
    {
      type: "synthetic",
      metadata: { source: reviewer, review: recorded?.["review"] },
    },
    { type: "synthetic", metadata: { source: reviewer, review: "bogus" } },
  );
  const forked = (await rpc.status({ sessionID: "ses_fork" })).latest;
  ok(forked);
  equal(forked.sessionID, "ses_fork");
  equal(forked.reviewThreadId, "ses_fork");
  equal(forked.turn.id, report.turn.id);
  deepEqual(forked.review_output, output);
  fake.addSession({ id: "ses_blank" });
  equal((await rpc.status({ sessionID: "ses_blank" })).latest, null);
});

await test("targets lists local branches or recent commits of the session location", async (t) => {
  const { fake, rpc, git } = await boot(t);
  git("switch", "-c", "topic");
  git("branch", "alpha");
  writeFileSync(join(fake.host.location.directory, "data.txt"), "two\n");
  git("commit", "-qam", "Second change");
  const branches = await rpc.targets({ kind: "branch" });
  deepEqual(branches, {
    currentBranch: "topic",
    branches: ["main", "alpha", "topic"],
    commits: [],
  });
  const commits = await rpc.targets({
    sessionID: "ses_parent",
    kind: "commit",
  });
  equal(commits.currentBranch, null);
  deepEqual(commits.branches, []);
  deepEqual(
    commits.commits.map((commit) => commit.title),
    ["Second change", "Baseline"],
  );
  equal(commits.commits[0]?.sha, git("rev-parse", "HEAD"));
  deepEqual(
    (await rpc.targets({ sessionID: "", kind: "branch" })).branches.length,
    3,
  );
  deepEqual(
    (await rpc.targets({ sessionID: "ses_parent", kind: "branch" }))
      .currentBranch,
    "topic",
  );
  fake.addSession({ id: "ses_elsewhere", directory: "/somewhere/else" });
  await rejects(
    rpc.targets({ sessionID: "ses_elsewhere", kind: "branch" }),
    /Use the parent session's location/,
  );
});

await test("a detached HEAD has no current branch", async (t) => {
  const { rpc, git } = await boot(t);
  git("checkout", "-q", "--detach");
  const result = await rpc.targets({ kind: "branch" });
  equal(result.currentBranch, null);
  deepEqual(result.branches, ["main"]);
});

await test("targets outside a repository are empty lists", async (t) => {
  const { fake, rpc, directory } = await boot(t);
  rmSync(join(directory, ".git"), { recursive: true });
  deepEqual(await rpc.targets({ kind: "branch" }), {
    currentBranch: null,
    branches: [],
    commits: [],
  });
  deepEqual(
    (await rpc.targets({ sessionID: "ses_parent", kind: "commit" })).commits,
    [],
  );
  equal(fake.created.length, 0);
});

await test("/review without instructions asks the TUI to pick a target", async (t) => {
  const { fake, rpc } = await boot(t);
  const command = fake.commands.get("review");
  ok(command);
  equal(command.description, "review my current changes and find issues");
  await command.execute({
    sessionID: "ses_parent",
    prompt: { text: "  " },
    delivery: "steer",
  });
  deepEqual(fake.emitted, [
    { name: "pick", data: { sessionID: "ses_parent" } },
  ]);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  await rejects(
    command.execute({
      sessionID: "ses_parent",
      prompt: { text: "" },
      delivery: "steer",
    }),
    /is disabled while a task is in progress/,
  );
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
  await rejects(
    command.execute({
      sessionID: "ses_unknown",
      prompt: { text: "" },
      delivery: "steer",
    }),
    /not found/,
  );
});

await test("/review with instructions runs the review and waits for it to finish", async (t) => {
  const { fake } = await boot(t);
  const command = fake.commands.get("review");
  ok(command);
  const finished = command.execute({
    sessionID: "ses_parent",
    prompt: { text: " --base main " },
    delivery: "steer",
  });
  await until(() => fake.prompts.length === 1, "the review prompt");
  equal(fake.created[0]?.title, "Code review: --base main");
  equal(fake.prompts[0]?.text, "--base main");
  fake.finish("ses_child_1", "succeeded", reply);
  await finished;
  equal(fake.storage.has("active/ses_parent"), false);
  equal(fake.synthetics.length, 1);
});

await test("the review command is disabled while the session is busy or reviewing", async (t) => {
  const { fake, rpc } = await boot(t);
  const command = fake.commands.get("review");
  ok(command);
  const disabled =
    /^Error: '\/review' is disabled while a task is in progress\.$/;
  fake.addSession({ id: "ses_busy", busy: 20, idle: 10 });
  for (const text of ["", "Check it"]) {
    for (const delivery of ["steer", "queue"] as const) {
      await rejects(
        command.execute({ sessionID: "ses_busy", prompt: { text }, delivery }),
        disabled,
      );
    }
  }
  equal(fake.created.length, 0);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  await rejects(
    command.execute({
      sessionID: "ses_parent",
      prompt: { text: "" },
      delivery: "steer",
    }),
    disabled,
  );
  equal(
    fake.emitted.some((event) => event.name === "pick"),
    false,
  );
  fake.finish(run.delegateSessionID, "succeeded", reply);
  await rpc.wait({ sessionID: "ses_parent", turnID: run.turn.id });
  await command.execute({
    sessionID: "ses_parent",
    prompt: { text: "" },
    delivery: "steer",
  });
  equal(fake.emitted.at(-1)?.name, "pick");
});

await test("stopping the plugin leaves a running review recoverable and silent", async (t) => {
  const logged = mock.method(console, "error", () => undefined);
  t.after(() => {
    logged.mock.restore();
  });
  const { fake, rpc, cleanup } = await boot(t);
  const run = await rpc.start({ sessionID: "ses_parent", target: custom });
  ok(fake.subscriptions.every((signal) => !signal.aborted));
  cleanup();
  ok(fake.subscriptions.every((signal) => signal.aborted));
  for (let tick = 0; tick < 20; tick += 1)
    await new Promise((resolve) => setImmediate(resolve));
  deepEqual(fake.storage.get("active/ses_parent"), {
    ...run,
    turn: { id: run.turn.id, status: "inProgress" },
  });
  equal(logged.mock.callCount(), 0);
  equal(
    fake.emitted.some((event) => event.name === "exited"),
    false,
  );
});
