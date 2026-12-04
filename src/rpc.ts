import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { reviewOutput, reviewTarget } from "./schema.js";

export const sessionInput = z.object({ sessionID: z.string() });
const lookup = sessionInput.extend({
  turnID: z.string().optional(),
  reviewThreadId: z.string().optional(),
});

const turnItem = z.object({
  type: z.literal("userMessage"),
  id: z.string(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
});

export const started = sessionInput.extend({
  reviewThreadId: z.string(),
  delegateSessionID: z.string(),
  turn: z.object({
    id: z.string(),
    status: z.literal("inProgress"),
    items: z.array(turnItem).optional(),
  }),
  target: reviewTarget,
  user_facing_hint: z.string(),
  directory: z.string().optional(),
  ephemeral: z.boolean().optional(),
});

export const exited = started.extend({
  turn: z.object({
    id: z.string(),
    status: z.enum(["completed", "interrupted", "failed"]),
  }),
  review_output: reviewOutput.nullable(),
  review: z.string(),
  text: z.string(),
  error: z.string().optional(),
});

export type Started = z.infer<typeof started>;
export type Exited = z.infer<typeof exited>;

const model = z.object({
  providerID: z.string().min(1),
  id: z.string().min(1),
  variant: z.string().min(1).optional(),
});
export const startInput = sessionInput.extend({
  target: reviewTarget,
  user_facing_hint: z.string().nullish(),
  delivery: z
    .literal("inline", {
      error: (issue) =>
        `unknown variant \`${String(issue.input)}\`, expected \`inline\``,
    })
    .nullish(),
  model: model.optional(),
  ephemeral: z.boolean().optional(),
});
export type StartInput = z.infer<typeof startInput>;

const reviewItem = z.object({
  seq: z.number().int(),
  callID: z.string(),
  tool: z.string(),
  state: z.enum(["started", "completed", "failed"]),
  input: z.record(z.string(), z.unknown()),
  output: z.string().optional(),
  error: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
});
export type ReviewItem = z.infer<typeof reviewItem>;

const invalid = { invalid_request: z.object({}).strict() };

export const Review = Rpc.define({
  id: "review",
  methods: {
    start: {
      input: startInput,
      output: started,
      errors: { ...invalid, internal: z.object({}).strict() },
    },
    wait: { input: lookup, output: exited, errors: invalid },
    cancel: {
      input: sessionInput.extend({ delegateSessionID: z.string().optional() }),
      output: z.object({ interrupted: z.boolean() }),
      errors: invalid,
    },
    status: {
      input: sessionInput,
      output: z.object({
        active: started.nullable(),
        latest: exited.nullable(),
      }),
      errors: invalid,
    },
    targets: {
      input: z.object({
        sessionID: z.string().optional(),
        kind: z.enum(["branch", "commit"]),
      }),
      output: z.object({
        currentBranch: z.string().nullable(),
        branches: z.array(z.string()),
        commits: z.array(z.object({ sha: z.string(), title: z.string() })),
      }),
      errors: invalid,
    },
    progress: {
      input: sessionInput.extend({
        turnID: z.string(),
        after: z.number().int().nonnegative().optional(),
      }),
      output: z.object({
        events: z.array(reviewItem),
        cursor: z.number().int(),
        done: z.boolean(),
      }),
      errors: invalid,
    },
  },
  events: {
    pick: { schema: sessionInput },
    queued: { schema: sessionInput.extend({ message: z.string() }) },
    entered: { schema: started },
    exited: { schema: exited },
    activity: {
      schema: sessionInput.extend({
        turnID: z.string(),
        callID: z.string(),
        tool: z.string(),
        state: z.string(),
        input: z.record(z.string(), z.unknown()),
      }),
    },
  },
});
