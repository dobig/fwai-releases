#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- maintainer script.
// fwai: no args lists every upstream string the builds rebrand (review it at each sync);
// `--revertable <base> <ref> files…` lists files that can return to <base> (upstream) unchanged in
// the build; `--verify <ref> files…` fails on files that no longer build as <ref> has them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  fwaiBrandModule,
  fwaiBrandSource,
  isBrandTransformedPath,
} from "./lib/fwai-brand-transform.ts";

/** Where the transform runs: everything the web, desktop, server and mobile builds bundle. */
const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });
const show = (ref: string, file: string): string | null => {
  try {
    return git("show", `${ref}:${file}`);
  } catch {
    return null;
  }
};

function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) out.push(`  ${i + 1}: - ${a[i]?.trim()}\n  ${i + 1}: + ${b[i]?.trim()}`);
  }
  return out;
}

const args = process.argv.slice(2);
if (args[0] === "--revertable") {
  const [, base, ref, ...files] = args;
  for (const file of files) {
    const before = show(base!, file);
    const after = show(ref!, file);
    if (before === null || after === null || !isBrandTransformedPath(file)) continue;
    if ((fwaiBrandSource(before, file, { identity: true }) ?? before) === after) console.log(file);
  }
} else if (args[0] === "--verify") {
  const [, ref, ...files] = args;
  let differ = 0;
  for (const file of files) {
    const expected = show(ref!, file);
    const source = NodeFS.readFileSync(file, "utf8");
    const built = fwaiBrandModule(source, NodePath.resolve(file)) ?? source;
    if (built === expected) continue;
    differ++;
    console.log(`${file}\n${lineDiff(expected ?? "", built).join("\n")}`);
  }
  console.error(`${files.length - differ}/${files.length} file(s) build as <ref> has them`);
  if (differ > 0) process.exitCode = 1;
} else {
  const files = git("ls-files").split("\n").filter(isBrandTransformedPath);
  let changed = 0;
  for (const file of files) {
    let source: string;
    try {
      source = NodeFS.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const branded = fwaiBrandModule(source, NodePath.resolve(file));
    if (branded === null) continue;
    changed++;
    console.log(`${file}\n${lineDiff(source, branded).join("\n")}`);
  }
  console.error(`${changed} file(s) changed by the brand transform`);
}
