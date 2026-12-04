import { notEqual } from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";

const source = new URL("../src/", import.meta.url);
const executables = new Set(["cli.mjs"]);

await test("every source module loads, so coverage measures all of them", async () => {
  const modules = readdirSync(source).filter(
    (name) => /\.m?js$/.test(name) && !executables.has(name),
  );
  for (const name of modules) {
    const exports: unknown = await import(new URL(name, source).href);
    notEqual(Object.keys(exports ?? {}).length, 0, name);
  }
});
