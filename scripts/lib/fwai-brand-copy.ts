// fwai: rewrites upstream T3 Code names in one string literal, template chunk or JSX text (raw
// source, escapes intact), so upstream files keep upstream's strings (docs/fwai/upstream.md,
// Branding). Erasable TS only: the mobile Babel plugin requires it directly.

/** Product names in copy. Safe everywhere: no id or key spells them. */
const PRODUCT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Not in paths (`/Applications/T3 Code.app`, `/opt/T3 Code/t3code`): their tests are about
  // quoting the space.
  [/(?<!\/)T3 Code(?!\/)/g, "fwai"],
  [/T3(?:\+|%20)Code/g, "fwai"],
  [/T3 Connect/g, "fwai Connect"],
  // JSX text that wraps between the two words; the line break stays, so lines still map.
  [/T3(\n\s*)Connect/g, "fwai$1Connect"],
  [/(?<!\/)T3(\n\s*)Code(?!\/)/g, "fwai$1"],
  [/T3 Account/g, "fwai Account"],
  [/T3 Chat/g, "Classic"],
  // Upstream's installers put upstream's `t3` (and its accounts) on the machine.
  [
    /https:\/\/t3\.codes\/install\.(sh|ps1)\b/g,
    "https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.$1",
  ],
  // The desktop custom frontend picker links upstream's guide and terms; fwai publishes its guide
  // and the MIT license (its liability terms) in the release repository.
  [
    /https:\/\/t3\.codes\/docs\/custom-frontends\b/g,
    "https://github.com/dobig/fwai-releases/blob/prod/docs/user/custom-frontends.md",
  ],
  [
    /https:\/\/t3\.codes\/terms-of-service#liability\b/g,
    "https://github.com/dobig/fwai-releases/blob/prod/LICENSE",
  ],
  [/T3 Tools’ liability/g, "fwai’s liability"],
];

// Bare "T3", the `t3` command, `.t3`, scheme and bundle ids also spell storage keys and fixtures
// that keep upstream's names, so they apply only to files in fwai-brand-files.txt, each checked to
// build exactly as fwai had it. Never matches `@t3tools/`, `T3CODE_*`, `t3_*` or `t3-chat`.
const IDENTITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // "T3's browser", "a T3 thread"; not T3_SSH_*, T3CODE_*, T3Code*, [T3.Env].
  [/(?<![\w.\-/[])T3(?![\w-]|\.\w)/g, "fwai"],
  [/pingdotgg\/t3code/g, "dobig/fwai-releases"],
  [/com\.t3tools\.t3code/g, "com.fwaii.code"],
  [/com\.t3tools\.T3Code/g, "com.fwaii.Code"],
  // URL scheme, service unit, WM class, PR branch prefix `t3code/pr-N`; not `t3code:` keys.
  [/(?<![\w.\-@/])t3code(?=:\/\/|-dev\b|-preview\b|\.service\b|\/pr-|$|[\s"'`()])/g, "fwai"],
  // Data directory: `~/.t3`, `$HOME/.t3/…`, `C:\\Users\\me\\.t3\\…`.
  [/(?<=^|[/\\~\s"'`])\.t3(?=$|[/\\\s"'`])/g, ".fwai"],
  // The command in prose and commands (`t3 connect`, `t3@1.2.3`, `t3.exe`), the archive prefix
  // before an interpolation (`t3-${version}`), and paths ending in the executable (`bin/t3`).
  // Never `t3/…`: service tags, `refs/t3/…` and `/.well-known/t3/…` keep upstream's spelling.
  [/(?<![\w.\-@/\\]|-g )t3(?=$|[\s`"'@\\]|-$|\.cmd\b|\.exe\b)/g, "fwai"],
  [/(?<=[/\\])t3(?=$|[\s`"']|\.cmd\b|\.exe\b)/g, "fwai"],
];

const QUICK_CHECK = /T3|t3/;

const apply = (text: string, rules: ReadonlyArray<readonly [RegExp, string]>) => {
  let result = text;
  for (const [pattern, replacement] of rules) result = result.replace(pattern, replacement);
  return result;
};

export function fwaiBrandCopy(text: string, options?: { readonly identity?: boolean }): string {
  if (!QUICK_CHECK.test(text)) return text;
  const named = apply(text, PRODUCT_RULES);
  return options?.identity ? apply(named, IDENTITY_RULES) : named;
}
