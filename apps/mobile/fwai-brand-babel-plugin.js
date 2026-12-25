// fwai: Metro's half of the build-time branding (scripts/lib/fwai-brand-transform.ts is the Vite
// half): rewrites upstream T3 Code names in string literals, template chunks, regex literals and
// JSX text, never in module specifiers. Metro caches transforms by source, so run it with
// `--clear` after editing scripts/lib/fwai-brand-files.txt.
const fs = require("node:fs");
const path = require("node:path");

const { fwaiBrandCopy } = require("../../scripts/lib/fwai-brand-copy.ts");

const repoRoot = path.resolve(__dirname, "../..");
const identityFiles = new Set();
const skippedFiles = new Set();
for (const raw of fs
  .readFileSync(path.join(repoRoot, "scripts/lib/fwai-brand-files.txt"), "utf8")
  .split("\n")) {
  const line = raw.trim();
  if (line === "" || line.startsWith("#")) continue;
  if (line.startsWith("!")) skippedFiles.add(line.slice(1));
  else identityFiles.add(line);
}
const MODULE_SPECIFIER_CALLEES = new Set(["require", "require.resolve", "jest.mock"]);
const IGNORE_MARKER = "fwai-brand-ignore-file";

function calleeName(node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Import") return "import";
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
    const object = calleeName(node.object);
    return object ? `${object}.${node.property.name}` : null;
  }
  return null;
}

function isModuleSpecifier(stringPath) {
  const parent = stringPath.parent;
  if (
    (parent.type === "ImportDeclaration" ||
      parent.type === "ExportAllDeclaration" ||
      parent.type === "ExportNamedDeclaration") &&
    parent.source === stringPath.node
  ) {
    return true;
  }
  if (parent.type === "TSExternalModuleReference" || parent.type === "TSModuleDeclaration") {
    return true;
  }
  if (parent.type === "TSLiteralType" && stringPath.parentPath.parent.type === "TSImportType") {
    return true;
  }
  if (parent.type === "CallExpression" && parent.arguments[0] === stringPath.node) {
    const name = calleeName(parent.callee);
    return name === "import" || MODULE_SPECIFIER_CALLEES.has(name);
  }
  return parent.type === "ImportExpression";
}

// Babel merges every plugin's visitors into one walk, so GT's precomputeMessages would hash a
// tagged template before its chunks were branded; the whole file is branded on Program entry.
const brandVisitor = {
  StringLiteral(stringPath, state) {
    if (state.fwaiSkip || isModuleSpecifier(stringPath)) return;
    const value = fwaiBrandCopy(stringPath.node.value, state.fwaiOptions);
    if (value === stringPath.node.value) return;
    stringPath.node.value = value;
    delete stringPath.node.extra;
  },
  TemplateElement(elementPath, state) {
    if (state.fwaiSkip) return;
    const { raw, cooked } = elementPath.node.value;
    const brandedRaw = fwaiBrandCopy(raw, state.fwaiOptions);
    if (brandedRaw === raw) return;
    elementPath.node.value = {
      raw: brandedRaw,
      cooked: cooked == null ? cooked : fwaiBrandCopy(cooked, state.fwaiOptions),
    };
  },
  RegExpLiteral(regexPath, state) {
    if (state.fwaiSkip) return;
    const pattern = fwaiBrandCopy(regexPath.node.pattern, state.fwaiOptions);
    if (pattern === regexPath.node.pattern) return;
    regexPath.node.pattern = pattern;
    delete regexPath.node.extra;
  },
  JSXText(textPath, state) {
    if (state.fwaiSkip) return;
    const value = fwaiBrandCopy(textPath.node.value, state.fwaiOptions);
    if (value === textPath.node.value) return;
    textPath.node.value = value;
    delete textPath.node.extra;
  },
};

module.exports = function fwaiBrandBabelPlugin() {
  return {
    name: "fwai-brand",
    visitor: {
      Program(programPath, state) {
        const filename = state.filename ?? "";
        const relative = path.relative(repoRoot, filename).split(path.sep).join("/");
        state.fwaiSkip =
          filename === "" ||
          filename.includes(`${path.sep}node_modules${path.sep}`) ||
          !(relative.startsWith("apps/mobile/src/") || relative.startsWith("packages/")) ||
          relative.includes("/scripts/") ||
          skippedFiles.has(relative) ||
          state.file.code.includes(IGNORE_MARKER);
        state.fwaiOptions = { identity: identityFiles.has(relative) };
        if (!state.fwaiSkip) programPath.traverse(brandVisitor, state);
      },
    },
  };
};
