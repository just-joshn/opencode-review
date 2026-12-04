import { equal, match } from "node:assert/strict";
import { test } from "node:test";
import { decodePrompt } from "../src/input.mjs";

const bytes = (...values: number[]) => Uint8Array.from(values);
const text = (value: string) => new TextEncoder().encode(value);

function deepEqualText(
  result: ReturnType<typeof decodePrompt>,
  expected: string,
) {
  if (!("text" in result)) throw new Error(result.error);
  equal(result.text, expected);
}

await test("UTF-8 prompts decode and lose a byte order mark", () => {
  deepEqualText(decodePrompt(text("Check ✓ output")), "Check ✓ output");
  deepEqualText(decodePrompt(bytes(0xef, 0xbb, 0xbf, 0x68, 0x69)), "hi");
});

await test("UTF-16 prompts with a byte order mark decode in both byte orders", () => {
  deepEqualText(decodePrompt(bytes(0xff, 0xfe, 0x68, 0x00, 0x69, 0x00)), "hi");
  deepEqualText(decodePrompt(bytes(0xfe, 0xff, 0x00, 0x68, 0x00, 0x69)), "hi");
  deepEqualText(decodePrompt(bytes(0xff, 0xfe, 0x3d, 0xd8, 0x00, 0xde)), "😀");
});

function failure(result: ReturnType<typeof decodePrompt>) {
  if (!("error" in result)) throw new Error("Expected a decoding error");
  return result.error;
}

await test("broken UTF-16 and UTF-32 prompts are rejected with the reference texts", () => {
  equal(
    failure(decodePrompt(bytes(0xff, 0xfe, 0x68))),
    "input looked like UTF-16LE but could not be decoded. Convert it to UTF-8 and retry.",
  );
  equal(
    failure(decodePrompt(bytes(0xfe, 0xff, 0xd8, 0x00))),
    "input looked like UTF-16BE but could not be decoded. Convert it to UTF-8 and retry.",
  );
  equal(
    failure(
      decodePrompt(bytes(0xff, 0xfe, 0x00, 0x00, 0x68, 0x00, 0x00, 0x00)),
    ),
    "input appears to be UTF-32LE. Convert it to UTF-8 and retry.",
  );
  equal(
    failure(
      decodePrompt(bytes(0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x68)),
    ),
    "input appears to be UTF-32BE. Convert it to UTF-8 and retry.",
  );
});

await test("invalid UTF-8 names the offset of the first bad byte", () => {
  const message = (...values: number[]) =>
    failure(decodePrompt(bytes(...values)));
  const tail =
    "Convert it to UTF-8 and retry (e.g., `iconv -f <ENC> -t UTF-8 prompt.txt`).";
  equal(
    message(0x68, 0x69, 0xff, 0x21),
    `input is not valid UTF-8 (invalid byte at offset 2). ${tail}`,
  );
  for (const sequence of [
    [0x80],
    [0xc0, 0x80],
    [0xc3],
    [0xc3, 0x28],
    [0xe0, 0x80, 0x80],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xf5],
    [0xe2, 0x82],
  ])
    match(message(0x61, ...sequence), /offset 1\)/);
});
