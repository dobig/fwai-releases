// fwai: the local audit log: one line per command, newest first, rotated by size.
// oxlint-disable effecttsgo/node-builtin-import -- Reads the log file as written and seeds broken lines.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiLocalExecAuditEntry,
  FwaiLocalExecutionId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as LocalExecAuditLog from "./LocalExecAuditLog.ts";

let dir = "";
beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-audit-"));
});
afterEach(() => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

const entry = (index: number): FwaiLocalExecAuditEntry => ({
  at: `2026-12-14T10:00:0${index}.000Z`,
  executionId: FwaiLocalExecutionId.make(`exec-${index}`),
  environmentId: EnvironmentId.make("env-cloud"),
  threadId: ThreadId.make("thread-main"),
  command: `echo ${index}`,
  cwd: "/Users/me/项目 A",
  exitCode: index % 2 === 0 ? 0 : null,
  failure: index % 2 === 0 ? null : "timeout",
  durationMs: index,
});

describe("LocalExecAuditLog", () => {
  it.effect("writes a line per command and lists them newest first", () =>
    Effect.gen(function* () {
      const path = NodePath.join(dir, "state", LocalExecAuditLog.AUDIT_FILE_NAME);
      const log = yield* LocalExecAuditLog.make({ path });
      for (const index of [1, 2, 3]) yield* log.append(entry(index));

      const listed = yield* log.list({});
      assert.strictEqual(listed.path, path);
      assert.deepStrictEqual(listed.entries, [entry(3), entry(2), entry(1)]);
      assert.deepStrictEqual((yield* log.list({ limit: 1 })).entries, [entry(3)]);
      assert.deepStrictEqual((yield* log.list({ before: entry(3).at })).entries, [
        entry(2),
        entry(1),
      ]);
      assert.strictEqual(NodeFS.readFileSync(path, "utf8").trim().split("\n").length, 3);
      assert.strictEqual(NodeFS.statSync(path).mode & 0o777, 0o600);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("moves the file aside when it grows past its size and keeps listing both", () =>
    Effect.gen(function* () {
      const path = NodePath.join(dir, LocalExecAuditLog.AUDIT_FILE_NAME);
      const lineBytes = Buffer.byteLength(`${JSON.stringify(entry(1))}\n`);
      const log = yield* LocalExecAuditLog.make({ path, maxBytes: lineBytes * 2 + 10 });
      for (const index of [1, 2, 3, 4, 5]) yield* log.append(entry(index));

      // 1 and 2 went to .1 when 3 arrived; 3 and 4 replaced them there when 5 arrived.
      assert.strictEqual(NodeFS.readFileSync(path, "utf8").trim().split("\n").length, 1);
      assert.strictEqual(NodeFS.readFileSync(`${path}.1`, "utf8").trim().split("\n").length, 2);
      assert.deepStrictEqual(
        (yield* log.list({})).entries.map((listed) => listed.executionId),
        ["exec-5", "exec-4", "exec-3"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips lines it cannot read and lists nothing before the first command", () =>
    Effect.gen(function* () {
      const path = NodePath.join(dir, LocalExecAuditLog.AUDIT_FILE_NAME);
      const log = yield* LocalExecAuditLog.make({ path });
      assert.deepStrictEqual((yield* log.list({})).entries, []);
      NodeFS.writeFileSync(path, "not json\n");
      yield* log.append(entry(1));
      assert.deepStrictEqual((yield* log.list({})).entries, [entry(1)]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
