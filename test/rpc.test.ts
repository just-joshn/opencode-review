import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { Review, startInput } from "../src/rpc.js";

const base = {
  sessionID: "ses_parent",
  target: { type: "uncommittedChanges" },
} as const;

await test("start accepts inline delivery and none", () => {
  for (const delivery of ["inline", null, undefined]) {
    equal(startInput.safeParse({ ...base, delivery }).success, true);
  }
});

await test("start names an unsupported delivery the way the reference does", () => {
  const result = startInput.safeParse({ ...base, delivery: "detached" });
  equal(result.success, false);
  deepEqual(
    result.error.issues.map((issue) => issue.message),
    ["unknown variant `detached`, expected `inline`"],
  );
});

await test("the contract declares the errors every method can return", () => {
  const { methods } = Review;
  deepEqual(Object.keys(methods.start.errors).sort(), [
    "internal",
    "invalid_request",
  ]);
  for (const method of [
    "wait",
    "cancel",
    "status",
    "targets",
    "progress",
  ] as const) {
    deepEqual(Object.keys(methods[method].errors), ["invalid_request"]);
  }
});
