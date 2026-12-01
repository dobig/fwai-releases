// fwai-brand-ignore-file: the cases spell upstream's names on purpose.
import { describe, expect, it } from "vite-plus/test";

import { fwaiBrandSource } from "./fwai-brand-transform.ts";

describe("fwaiBrandSource", () => {
  it("brands strings, templates, regexes and JSX text but not module specifiers", () => {
    const source = [
      'import { x } from "./T3 Code";',
      'export * from "./t3";',
      'const lazy = import("./T3 Code.ts");',
      'const required = require("T3 Code");',
      "const emoji = '😀';",
      "const title: string = `T3 Code ${version} t3-${version}`;",
      'const node = <div title="T3 Connect">Open T3 Code {name}</div>;',
      "const scheme = /^t3code(-dev)?:/;",
      'const dir = path.join(home, ".t3", "bin", "t3");',
      "// T3 Code in a comment stays",
    ].join("\n");
    expect(fwaiBrandSource(source, "/repo/a.tsx", { identity: true })).toBe(
      [
        'import { x } from "./T3 Code";',
        'export * from "./t3";',
        'const lazy = import("./T3 Code.ts");',
        'const required = require("T3 Code");',
        "const emoji = '😀';",
        "const title: string = `fwai ${version} fwai-${version}`;",
        'const node = <div title="fwai Connect">Open fwai {name}</div>;',
        "const scheme = /^fwai(-dev)?:/;",
        'const dir = path.join(home, ".fwai", "bin", "fwai");',
        "// T3 Code in a comment stays",
      ].join("\n"),
    );
  });

  it("applies only the product rules unless asked for identity", () => {
    expect(fwaiBrandSource('const a = ["T3 Code", ".t3"];', "/repo/a.ts")).toBe(
      'const a = ["fwai", ".t3"];',
    );
  });

  it("returns null when nothing changes or the file opts out", () => {
    expect(fwaiBrandSource('import "@t3tools/shared";', "/repo/a.ts")).toBeNull();
    expect(
      fwaiBrandSource('// fwai-brand-ignore-file\nconst a = "T3 Code";', "/repo/a.ts"),
    ).toBeNull();
  });
});
