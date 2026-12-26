import { describe, expect, it } from "vite-plus/test";

import {
  isBareSpecifier,
  makeServerModuleRoots,
  toBuiltinParentUrl,
  withHooksPreload,
} from "./serverModuleHooks.ts";

const posix = makeServerModuleRoots({
  bundleRoot: "/var/state/desktop-runtime/b1",
  builtinRoot: "/Applications/fwai.app/Contents/Resources/app.asar",
  platform: "darwin",
  realpath: (path) => path.replace(/^\/var\//, "/private/var/"),
});

describe("server module hooks", () => {
  it("resolves the bundle's packages from the package, under either path spelling", () => {
    for (const parent of [
      "file:///var/state/desktop-runtime/b1/apps/server/dist/server-x.mjs",
      "file:///private/var/state/desktop-runtime/b1/apps/server/dist/server-x.mjs",
    ]) {
      expect(toBuiltinParentUrl(posix, parent)).toBe(
        "file:///Applications/fwai.app/Contents/Resources/app.asar/apps/server/dist/server-x.mjs",
      );
    }
    expect(
      toBuiltinParentUrl(posix, "file:///var/state/desktop-runtime/b10/apps/server/dist/a.mjs"),
    ).toBeUndefined();
    expect(
      toBuiltinParentUrl(posix, "file:///Applications/fwai.app/Contents/Resources/app.asar/x.mjs"),
    ).toBeUndefined();
  });

  it("matches Windows paths case-insensitively", () => {
    const windows = makeServerModuleRoots({
      bundleRoot: "C:\\Users\\a\\.fwai\\userdata\\desktop-runtime\\b1",
      builtinRoot: "C:\\Program Files\\fwai\\resources\\server.asar",
      platform: "win32",
      realpath: (path) => path,
    });
    expect(
      toBuiltinParentUrl(
        windows,
        "file:///c:/users/a/.fwai/userdata/desktop-runtime/b1/apps/server/dist/bin.mjs",
      ),
    ).toBe("file:///C:/Program%20Files/fwai/resources/server.asar/apps/server/dist/bin.mjs");
  });

  it("only remaps package names", () => {
    expect(["node-pty", "@cursor/sdk", "node-pty/package.json"].every(isBareSpecifier)).toBe(true);
    expect(
      ["./a.mjs", "../b", "/abs", "file:///x", "node:fs", "C:\\x", "#internal"].some(
        isBareSpecifier,
      ),
    ).toBe(false);
  });

  it("adds the preload to the server's own children and to nothing else", () => {
    const preload = (file: string, args: ReadonlyArray<string>) =>
      withHooksPreload(posix, { hooksPath: "/hooks.cjs", execPath: "/electron", file, args });
    const entry = "/private/var/state/desktop-runtime/b1/apps/server/dist/bin.mjs";
    expect(preload("/electron", [entry, "__document-text", "/a.docx"])).toEqual([
      "--require",
      "/hooks.cjs",
      entry,
      "__document-text",
      "/a.docx",
    ]);
    const worker = ["--input-type=module", "-e", `const baseUrl = "file://${entry}";`];
    expect(preload("/electron", worker)).toEqual(["--require", "/hooks.cjs", ...worker]);
    // Provider CLIs, and execPath runs that do not load the bundle, stay as they are.
    expect(preload("/usr/local/bin/claude", [entry])).toEqual([entry]);
    expect(preload("/electron", ["-e", "process.exit(0)"])).toEqual(["-e", "process.exit(0)"]);
    const once = ["--require", "/hooks.cjs", entry];
    expect(preload("/electron", once)).toBe(once);
  });
});
