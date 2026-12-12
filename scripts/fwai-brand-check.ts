#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- maintainer script.
// fwai: fails when built web, desktop or server output shows upstream's brand in a string users
// can see (not comments or source maps). Build first. `--literals` prints every brand-bearing
// string instead, to diff two builds.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseSync } from "vite-plus";

const OUTPUT_DIRS = ["apps/web/dist", "apps/desktop/dist-electron", "apps/server/dist"];
const UPSTREAM_BRAND =
  /T3 Code|T3 Connect|T3 Account|T3 Chat|com\.t3tools\.|t3code:\/\/|pingdotgg\/t3code/;
const BRAND_BEARING = /T3|t3|fwai/;
/** Strings that keep upstream's spelling on purpose. */
const ALLOWED: ReadonlyArray<RegExp> = [
  // Upstream's own MIT notice and third-party license texts.
  /Copyright \(c\) \d{4} T3 Tools/,
  // Data, not branding: upstream publishes the provider model manifest the server fetches.
  /raw\.githubusercontent\.com\/pingdotgg\/t3code\/main\/apps\/server\/src\/provider\/model-manifest\.json/,
];

function* files(dir: string): Generator<string> {
  for (const entry of NodeFS.readdirSync(dir)) {
    const path = NodePath.join(dir, entry);
    if (NodeFS.statSync(path).isDirectory()) yield* files(path);
    else if (/\.(?:[cm]?js|html)$/.test(entry)) yield path;
  }
}

function visibleStrings(path: string, code: string): string[] {
  if (path.endsWith(".html")) return code.split("\n");
  const parsed = parseSync(path, code);
  const strings: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (record.type === "Literal" && typeof record.value === "string") strings.push(record.value);
    else if (record.type === "TemplateElement") strings.push((record.value as { raw: string }).raw);
    else if (record.type === "JSXText") strings.push(record.value as string);
    for (const key in record) if (key !== "type") visit(record[key]);
  };
  visit(parsed.program);
  return strings;
}

const printLiterals = process.argv.includes("--literals");
let failures = 0;
let scanned = 0;
for (const dir of OUTPUT_DIRS) {
  if (!NodeFS.existsSync(dir)) {
    console.error(`missing ${dir}: build it first`);
    process.exitCode = 2;
    continue;
  }
  for (const file of files(dir)) {
    scanned++;
    const code = NodeFS.readFileSync(file, "utf8");
    if (!BRAND_BEARING.test(code)) continue;
    for (const text of visibleStrings(file, code)) {
      if (printLiterals) {
        for (const line of text.split("\n")) {
          if (BRAND_BEARING.test(line)) console.log(`${dir}\t${line.trim().slice(0, 300)}`);
        }
        continue;
      }
      if (!UPSTREAM_BRAND.test(text) || ALLOWED.some((allowed) => allowed.test(text))) continue;
      failures++;
      const match = UPSTREAM_BRAND.exec(text)!;
      const start = Math.max(0, match.index - 60);
      console.log(`${file}: …${text.slice(start, match.index + 60).replace(/\s+/g, " ")}…`);
    }
  }
}
if (!printLiterals) {
  console.error(`${scanned} built file(s) scanned, ${failures} upstream brand string(s)`);
  if (failures > 0) process.exitCode = 1;
}
