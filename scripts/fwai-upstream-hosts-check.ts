#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- maintainer script.
// fwai: fails when built web, desktop or server output holds an upstream account or hosted-service
// host (Clerk, T3 Chat, t3.codes) in a string literal that scripts/lib/fwai-upstream-hosts.ts does
// not allow. Comments and source maps do not count. Build first; pass directories to scan others.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseSync } from "vite-plus";

import { UPSTREAM_HOST_QUICK_CHECK, upstreamHostHits } from "./lib/fwai-upstream-hosts.ts";

const DEFAULT_DIRS = ["apps/web/dist", "apps/desktop/dist-electron", "apps/server/dist"];

function* files(dir: string): Generator<string> {
  for (const entry of NodeFS.readdirSync(dir)) {
    const path = NodePath.join(dir, entry);
    if (NodeFS.statSync(path).isDirectory()) yield* files(path);
    else if (/\.(?:[cm]?js|html)$/.test(entry)) yield path;
  }
}

function strings(path: string, code: string): string[] {
  if (path.endsWith(".html")) return code.split("\n");
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (record.type === "Literal" && typeof record.value === "string") found.push(record.value);
    else if (record.type === "TemplateElement") found.push((record.value as { raw: string }).raw);
    else if (record.type === "JSXText") found.push(record.value as string);
    for (const key in record) if (key !== "type") visit(record[key]);
  };
  visit(parseSync(path, code).program);
  return found;
}

const args = process.argv.slice(2);
const dirs = args.length > 0 ? args : DEFAULT_DIRS.filter((dir) => NodeFS.existsSync(dir));
if (dirs.length === 0) {
  console.error("no build output: build web, desktop and server first");
  process.exit(2);
}
const allowed = new Map<string, number>();
let violations = 0;
for (const dir of dirs) {
  for (const file of files(dir)) {
    const code = NodeFS.readFileSync(file, "utf8");
    if (!UPSTREAM_HOST_QUICK_CHECK.test(code)) continue;
    for (const text of strings(file, code)) {
      for (const hit of upstreamHostHits(text)) {
        if (hit.reason !== null) {
          const key = `${hit.host}\t${hit.reason}`;
          allowed.set(key, (allowed.get(key) ?? 0) + 1);
          continue;
        }
        violations++;
        const at = text.toLowerCase().indexOf(hit.host);
        console.log(`${file}: ${hit.host}: …${text.slice(Math.max(0, at - 60), at + 80)}…`);
      }
    }
  }
}
for (const [key, count] of allowed) console.error(`allowed ×${count}\t${key}`);
console.error(`${dirs.join(", ")}: ${violations} upstream host(s) not allowed`);
if (violations > 0) process.exitCode = 1;
