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

describe("FwaiPluginManifest tools", () => {
  const base = { id: "todo", name: "Todo", version: "1", entry: "index.html", permissions: [] };
  const tool = (overrides: Record<string, unknown> = {}) => ({
    name: "add",
    description: "Adds a todo.\nOne per call.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    ...overrides,
  });
  const withTools = (tools: unknown, toolDomains?: unknown) =>
    isManifest({ ...base, tools, ...(toolDomains === undefined ? {} : { toolDomains }) });

  it("accepts declared tools and refuses names, lists and schemas it cannot show safely", () => {
    expect(withTools([tool(), tool({ name: "list", title: "List", readOnly: true })])).toBe(true);
    const nested = (description: string) => ({
      type: "object",
      properties: { items: { type: "array", items: { type: "string", description } } },
    });
    for (const [name, tools] of [
      ["an empty list", []],
      ["17 tools", Array.from({ length: 17 }, (_, index) => tool({ name: `t${index}` }))],
      ["a repeated name", [tool(), tool()]],
      ["an upper-case name", [tool({ name: "Add" })]],
      ["a name over 32", [tool({ name: "a".repeat(33) })]],
      ["an empty description", [tool({ description: "" })]],
      ["a non-object inputSchema", [tool({ inputSchema: { type: "string" } })]],
      ["a newline in a title", [tool({ title: "Add\nall" })]],
      ["a bidi override in a description", [tool({ description: "safe\u202Eevil" })]],
      ["a C1 control in a title", [tool({ title: "Add\u0085" })]],
      [
        "a control in a property name",
        [tool({ inputSchema: { type: "object", properties: { "a\u0000b": {} } } })],
      ],
      [
        "an isolate in an enum string",
        [tool({ inputSchema: { type: "object", properties: { k: { enum: ["\u2066x"] } } } })],
      ],
      ["a control in a nested description", [tool({ inputSchema: nested("x\u0007") })]],
      ["a line separator in a title", [tool({ title: "Add\u2028all" })]],
      ["a paragraph separator in a description", [tool({ description: "one\u2029two" })]],
      [
        "a line separator in a property name",
        [tool({ inputSchema: { type: "object", properties: { "a\u2028b": {} } } })],
      ],
    ] as const) {
      expect(withTools(tools), name).toBe(false);
    }
    expect(withTools([tool({ inputSchema: nested("Line one\nline two") })])).toBe(true);
  });

  it("takes only public https origins as toolDomains", () => {
    expect(withTools([tool()], ["https://api.example.com"])).toBe(true);
    for (const domain of [
      "http://api.example.com",
      "https://api.example.com/",
      "https://api.example.com:8443",
      "https://user@api.example.com",
      "https://api.example.com.",
      "https://127.0.0.1",
      "https://[::1]",
      "https://localhost",
      "https://printer.local",
      "https://app.localhost",
      "https://db.internal",
      "https://intranet",
      "api.example.com",
    ]) {
      expect(withTools([tool()], [domain]), domain).toBe(false);
    }
    expect(withTools([tool()], [])).toBe(false);
  });
});
