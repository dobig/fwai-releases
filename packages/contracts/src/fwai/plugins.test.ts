import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  FwaiPluginManifest,
  fwaiSafeJsonSchemaIssue,
  fwaiSafeJsonSchemaMatches,
  FwaiPluginId,
} from "./plugins.ts";

const isManifest = Schema.is(FwaiPluginManifest);
const isPluginId = Schema.is(FwaiPluginId);

describe("FwaiSafeJsonSchema", () => {
  it("refuses regular expressions, formats, references and unknown keywords", () => {
    for (const schema of [
      { type: "string", pattern: "^(a+)+$" },
      { type: "object", patternProperties: { "^x": { type: "string" } } },
      { type: "string", format: "email" },
      { $ref: "#/definitions/node" },
      { definitions: { node: { type: "string" } } },
      { type: "object", properties: { nested: { $ref: "#" } } },
      { type: "string", contentMediaType: "text/html" },
    ]) {
      expect(fwaiSafeJsonSchemaIssue(schema)).toBeTypeOf("string");
    }
  });

  it("bounds depth, nodes and branches", () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < 9; index++) deep = { type: "array", items: deep };
    expect(fwaiSafeJsonSchemaIssue(deep)).toMatch(/nest/);
    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 64 }, (_, index) => [
          `k${index}`,
          { type: "array", items: { type: "array", items: { type: "array", items: {} } } },
        ]),
      ),
    };
    expect(fwaiSafeJsonSchemaIssue(wide)).toMatch(/nodes/);
    expect(
      fwaiSafeJsonSchemaIssue({ anyOf: Array.from({ length: 9 }, () => ({ type: "string" })) }),
    ).toMatch(/branches/);
  });

  it("checks values against the keywords it allows", () => {
    const schema = {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 5 },
        done: { type: "boolean" },
        tags: { type: "array", items: { enum: ["a", "b"] }, maxItems: 2 },
      },
      required: ["title"],
      additionalProperties: false,
    };
    expect(fwaiSafeJsonSchemaIssue(schema)).toBeUndefined();
    expect(fwaiSafeJsonSchemaMatches(schema, { title: "ok", tags: ["a"] })).toBe(true);
    expect(fwaiSafeJsonSchemaMatches(schema, { title: "" })).toBe(false);
    expect(fwaiSafeJsonSchemaMatches(schema, { done: true })).toBe(false);
    expect(fwaiSafeJsonSchemaMatches(schema, { title: "ok", extra: 1 })).toBe(false);
    expect(fwaiSafeJsonSchemaMatches(schema, { title: "ok", tags: ["c"] })).toBe(false);
    expect(fwaiSafeJsonSchemaMatches({ oneOf: [{ type: "string" }, { type: "number" }] }, 1)).toBe(
      true,
    );
  });

  it("reads only a schema's own properties, never Object.prototype's", () => {
    const schema = {
      type: "object",
      properties: { title: { type: "string" } },
      additionalProperties: false,
    };
    for (const value of [
      JSON.parse('{"__proto__":{"title":"x"}}'),
      { constructor: 1 },
      { toString: "x" },
      { hasOwnProperty: true },
    ]) {
      expect(fwaiSafeJsonSchemaMatches(schema, value)).toBe(false);
    }
    expect(fwaiSafeJsonSchemaMatches(schema, { title: "ok" })).toBe(true);
  });

  it("refuses a manifest whose kvSchema uses a pattern", () => {
    const manifest = {
      id: "board",
      name: "Board",
      version: "1.0.0",
      entry: "index.html",
      permissions: ["storage:kv"],
    };
    expect(isManifest(manifest)).toBe(true);
    expect(
      isManifest({ ...manifest, kvSchema: { cards: { type: "string", pattern: "a+" } } }),
    ).toBe(false);
    expect(isManifest({ ...manifest, kvSchema: { cards: { $ref: "#" } } })).toBe(false);
    expect(isManifest({ ...manifest, permissions: ["mcp:call"] })).toBe(false);
  });

  it("takes plugin ids that cannot name another folder", () => {
    expect(isPluginId("kanban-2")).toBe(true);
    for (const id of ["", "../x", "a/b", "a:b", ".hidden", "Upper", "a".repeat(64)]) {
      expect(isPluginId(id)).toBe(false);
    }
  });
});
