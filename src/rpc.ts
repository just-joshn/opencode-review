import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { reviewOutput, reviewTarget } from "./schema.js";

export const sessionInput = z.object({ sessionID: z.string() });
const lookup = sessionInput.extend({
  turnID: z.string().optional(),
  reviewThreadId: z.string().optional(),
});

export const started = sessionInput.extend({
  reviewThreadId: z.string(),
  delegateSessionID: z.string(),
  turn: z.object({ id: z.string(), status: z.literal("inProgress") }),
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
  delivery: z.literal("inline").nullish(),
  model: model.optional(),
  ephemeral: z.boolean().optional(),
});
export type StartInput = z.infer<typeof startInput>;

export const Review = Rpc.define({
  id: "review",
  methods: {
    start: {
      input: startInput,
      output: started,
      errors: { invalid_request: z.object({}).strict() },
    },
    wait: { input: lookup, output: exited },
    cancel: {
      input: sessionInput.extend({ delegateSessionID: z.string().optional() }),
      output: z.object({ interrupted: z.boolean() }),
    },
    status: {
      input: sessionInput,
      output: z.object({
        active: started.nullable(),
        latest: exited.nullable(),
      }),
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
    },
  },
  events: {
    pick: { schema: sessionInput },
    entered: { schema: started },
    exited: { schema: exited },
    activity: {
      schema: sessionInput.extend({
        turnID: z.string(),
        tool: z.string(),
        state: z.string(),
      }),
    },
  },
});
