// fwai: which command approvals Focus may answer together: same program, subcommand and flags.
// Only path operands and message texts may differ, so a group card lists every command verbatim.
// Anything this cannot read for certain keeps the whole command as its key and groups only with
// itself.

/** Shells whose `-c` script is the command the user actually approves. */
const WRAPPING_SHELLS = new Set(["sh", "bash", "zsh", "/bin/sh", "/bin/bash", "/bin/zsh"]);

/**
 * Programs whose arguments name or hold the code they run: shells in any other form, inline-code
 * interpreters, commands that run another command, and package runners. Their arguments are never
 * dropped, so they only group with the identical command.
 */
const RUNS_ITS_ARGUMENTS = new Set(
  [
    "sh bash zsh dash ksh fish csh tcsh pwsh powershell cmd",
    "node nodejs deno bun tsx ts-node perl ruby php lua osascript rscript awk gawk mawk nawk sed",
    "py pyw",
    "env sudo doas su runuser nohup nice ionice timeout time command exec builtin eval source .",
    "xargs parallel watch find ssh chroot flock stdbuf script strace unbuffer",
    "npx pnpx bunx uvx pipx dlx",
    // `git submodule foreach <script>`
    "foreach",
  ]
    .join(" ")
    .split(" "),
);
const PYTHON = /^python[0-9.]*$/;
/** `npm x`, `bun x`: as the first argument, `x` runs a package. */
const RUNS_A_PACKAGE = "x";
/**
 * Flags whose value is a message and may differ within a group, by program and subcommand. Elsewhere
 * `-m` is often a switch (`git rebase -m`, `gh pr merge -m`), so it is read as any other flag.
 */
const MESSAGE_FLAGS = new Map<string, ReadonlySet<string>>([
  ["git commit", new Set(["-m", "--message"])],
  ["git tag", new Set(["-m", "--message"])],
  ["gh pr create", new Set(["--title", "--body"])],
  ["gh issue create", new Set(["--title", "--body"])],
]);
/** Short flags, alone or bundled, that may take a script (`-c`, `-e`, `git rebase -ix`). */
const SHORT_SCRIPT_FLAG = /^-[a-z0-9]*[cex]/i;
const SUBCOMMAND_WORD = /^[a-z][a-z0-9-]*$/;
/**
 * An operand such as `a.test.ts` or `./build`, the only kind of argument that may differ. No `@`,
 * `:` or `=`, which mark versions, image tags, URLs and assignments (`a@1`, `nginx:1`, `CC=./x`).
 */
const PATH_LIKE = /^[\w%+,~./-]*[./][\w%+,~./-]*$/;

type Tokens = { readonly ok: true; readonly words: ReadonlyArray<string> } | { readonly ok: false };

/**
 * Splits a simple command line into words. Fails on anything that chains, redirects, substitutes,
 * expands (`$`, globs, braces) or backgrounds a command, on a line break, on unbalanced quotes, and
 * on a backslash the shell would not read as an escape (`C:\Windows`).
 */
function tokenize(command: string): Tokens {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "`" || char === "$") return { ok: false };
      else if (char === "\\") {
        const escaped = command[index + 1];
        if (escaped === undefined || !'"\\$`'.includes(escaped)) return { ok: false };
        word += escaped;
        index++;
      } else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (next === undefined || next === "\n" || /\w/.test(next)) return { ok: false };
      word += command[++index];
      inWord = true;
      continue;
    }
    if (char === " " || char === "\t") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      continue;
    }
    if ("|&;<>()`\n\r$*?[{".includes(char)) return { ok: false };
    word += char;
    inWord = true;
  }
  if (quote !== null) return { ok: false };
  if (inWord) words.push(word);
  return { ok: true, words };
}

function unwrapShell(words: ReadonlyArray<string>): string | null {
  const [shell, flag, script, ...rest] = words;
  if (shell === undefined || !WRAPPING_SHELLS.has(shell) || rest.length > 0) return null;
  return flag === "-c" || flag === "-lc" ? (script ?? null) : null;
}

function runsItsArguments(program: string): boolean {
  const base = program.slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1);
  const name = base.toLowerCase().replace(/\.exe$/, "");
  return RUNS_ITS_ARGUMENTS.has(name) || PYTHON.test(name);
}

/**
 * No signature when a plain word follows a flag (`git -C /repo push`), an argument runs code, a
 * short flag may take a script (`-ix`), a long flag may take the next word (`--upload-pack ./x`),
 * the subcommand is `config`, or a non-message argument is neither a plain word nor a path.
 */
function signatureOf(words: ReadonlyArray<string>): string | null {
  const [program, ...args] = words;
  // A leading `NAME=value` changes what the command does, so it never groups.
  if (program === undefined || program.includes("=") || runsItsArguments(program)) return null;
  if (args[0] === RUNS_A_PACKAGE) return null;
  const subcommand: string[] = [];
  const flags = new Set<string>();
  let readingSubcommand = true;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg.startsWith("-") && arg.length > 1) {
      readingSubcommand = false;
      const name = arg.split("=", 1)[0]!;
      const messageFlags = MESSAGE_FLAGS.get([program, ...subcommand].join(" "));
      if (!afterDoubleDash && messageFlags?.has(name)) {
        flags.add(name);
        // A word starting with `-` is never taken as the message; the loop reads it as a flag.
        const next = args[index + 1];
        if (name === arg && next !== undefined && !next.startsWith("-")) index++;
        continue;
      }
      if (arg === "--") afterDoubleDash = true;
      if (/\s/.test(arg) || SHORT_SCRIPT_FLAG.test(arg)) return null;
      const next = args[index + 1];
      const nextIsOperand = next !== undefined && !(next.startsWith("-") && next.length > 1);
      if (arg.startsWith("--") && arg !== "--" && name === arg && nextIsOperand) return null;
      flags.add(arg);
      continue;
    }
    if (runsItsArguments(arg)) return null;
    if (SUBCOMMAND_WORD.test(arg)) {
      // `git config core.fsmonitor ./x`: a setting's name and value are not paths.
      if (!readingSubcommand || arg === "config") return null;
      subcommand.push(arg);
      continue;
    }
    if (!PATH_LIKE.test(arg)) return null;
    readingSubcommand = false;
  }
  return JSON.stringify([program, subcommand, [...flags].sort()]);
}

/**
 * The grouping key of a command approval: `sig:` and the program, subcommand and flag names for a
 * simple command, else `exact:` and the command as written.
 */
export function focusCommandSignature(command: string): string {
  const trimmed = command.trim();
  const exact = `exact:${trimmed}`;
  const tokens = tokenize(trimmed);
  if (!tokens.ok) return exact;
  const script = unwrapShell(tokens.words);
  // The wrapped script must itself be a simple command; a nested shell has no signature.
  const words = script === null ? tokens : tokenize(script.trim());
  const signature = words.ok ? signatureOf(words.words) : null;
  return signature === null ? exact : `sig:${signature}`;
}
