import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

const modules = new URL("../node_modules/", import.meta.url);

// Correct the published signatures for the versions pinned in package-lock.json.
// Remove each correction when the dependency ships a compatible declaration.
const corrections = [
  {
    file: "@opencode/ai/dist/schema/events.d.ts",
    before: "type WithUsage<Event extends {\n    readonly usage?: Usage;\n",
    after:
      "type WithUsage<Event extends {\n    readonly usage?: Usage | undefined;\n",
  },
  {
    file: "@opentui/core/lib/KeyHandler.d.ts",
    before:
      "    emit<K extends keyof KeyHandlerEventMap>(event: K, ...args: KeyHandlerEventMap[K]): boolean;",
    after: '    emit: KeyHandler["emit"];',
  },
  {
    file: "@opentui/core/types.d.ts",
    before: "    readonly selectionBg?: RGBA;",
    after: "    readonly selectionBg?: RGBA | undefined;",
  },
  {
    file: "@opentui/core/types.d.ts",
    before: "    readonly selectionFg?: RGBA;",
    after: "    readonly selectionFg?: RGBA | undefined;",
  },
];

/** @type {Map<string, string>} */
const updates = new Map();
for (const { file, before, after } of corrections) {
  const target = new URL(file, modules);
  const current = updates.get(file) ?? readFileSync(target, "utf8");
  if (current.includes(after)) continue;
  const start = current.indexOf(before);
  if (start === -1 || start !== current.lastIndexOf(before)) {
    throw new Error(`Upstream declaration changed: ${file}`);
  }
  updates.set(file, current.replace(before, after));
}

for (const [file, contents] of updates) {
  const target = new URL(file, modules);
  const temporary = new URL(`${file}.${randomUUID()}.tmp`, modules);
  try {
    writeFileSync(temporary, contents, { flag: "wx" });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}
