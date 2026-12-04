import { z } from "zod";

export const reviewTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("uncommittedChanges") }),
  z.object({ type: z.literal("baseBranch"), branch: z.string() }),
  z.object({
    type: z.literal("commit"),
    sha: z.string(),
    title: z.string().nullish(),
  }),
  z.object({ type: z.literal("custom"), instructions: z.string() }),
]);

export type ReviewTarget = z.infer<typeof reviewTarget>;

export const finding = z.object({
  title: z.string(),
  body: z.string(),
  confidence_score: z.number(),
  priority: z.int32(),
  code_location: z.object({
    absolute_file_path: z.string(),
    line_range: z.object({ start: z.uint32(), end: z.uint32() }),
  }),
});

export const reviewOutput = z.object({
  findings: z.array(finding),
  overall_correctness: z.string(),
  overall_explanation: z.string(),
  overall_confidence_score: z.number(),
});
