// fwai: a command or text an agent wrote, for the user to read outside its thread, with what looks
// like a secret taken out: the shapes agent feedback is scrubbed of and the names confirm cards
// hide, without the paths, which are what the user has to see.
import { looksRandom, redactAll, SECRET_SHAPES } from "../feedback/scrubFeedback.ts";

const NAME = String.raw`[\w-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|credential|authorization)s?`;
/** One read from the environment is no value yet. */
const VALUE = String.raw`(?:"(?!\$)[^"\n]*"|'(?!\$)[^'\n]*'|(?!["']?\$)[^\s"',;&|]+)`;
/** `TOKEN=…`, `"apiKey": "…"`, `Authorization: Bearer …`. */
const ASSIGNED = new RegExp(
  String.raw`(\b${NAME}["']?\s*[=:]\s*(?:(?:Bearer|Basic|Token)\s+)?)${VALUE}`,
  "giu",
);
/** `--password …`. */
const FLAG = new RegExp(String.raw`(--?${NAME}\s+)(?!-)${VALUE}`, "giu");
const LOGIN_FLAG = String.raw`\s(?:-[a-zA-Z]*u\s*|--(?:proxy-)?user(?:\s+|=))`;
/** `-u name:password`, `--user="name:password"`, `-u :key`; the name stays. Each in its own quotes. */
const LOGINS = [
  new RegExp(String.raw`(${LOGIN_FLAG}"(?:[^"\n:\\]|\\.)*:)(?!\$)(?:[^"\n\\]|\\.)+`, "gu"),
  new RegExp(String.raw`(${LOGIN_FLAG}'[^'\n:]*:)[^'\n]+`, "gu"),
  new RegExp(
    String.raw`(${LOGIN_FLAG}[^\s"':]*:)(?!\$|\/\/|["']\$)(?:"[^"\n]*"|'[^'\n]*'|[^\s"'])+`,
    "gu",
  ),
];
/** Every pair of a cookie header: up to the quote around it, or as far as the pairs go. */
const COOKIE =
  /(["'])((?:set-)?cookie\s*:\s*)(?!\$)(?:(?!\1)[^\n])+|(\b(?:set-)?cookie[ \t]*:[ \t]*)(?!["'$])[^\s"';]+(?:;[ \t]*[^\s"';]+)*/giu;
/** The same given to curl by itself: `-b "a=1; b=2"`; a name without `=` is a file. */
const COOKIE_FLAG =
  /((?:^|\s)(?:-b\s*|--cookie(?:\s+|=)))(?:"(?!\$)[^"\n]*=[^"\n]*"|'(?!\$)[^'\n]*=[^'\n]*'|(?!["'$])[^\s"'=]+=[^\s"']+)/gu;
const COOKIE_NAMED = new RegExp(
  String.raw`(\b[\w-]*cookies?["']?\s*(?:=|:(?=\s*["'])))\s*${VALUE}`,
  "giu",
);
/** A tool whose short flag takes the password: the flag is found among its other ones. */
const SHORT_FLAG = new RegExp(
  String.raw`(\b(?:sshpass\b(?:\s+-(?!p)\S+)*\s+-p|(?:redis-cli|valkey-cli|keydb-cli)\b[^\n;|&]*?\s-a)\s*)${VALUE}`,
  "gu",
);
/** Also one cut short: what follows its first line is the key. */
const KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu;
const LONG_RUN = /[\w+=-]{32,}/gu;
/** Which commit is meant, git says in the open. */
const COMMIT = /(?:^|=)(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const HIDDEN = "[hidden]";

export const withoutSecrets = (text: string): string =>
  redactAll(
    LOGINS.reduce((shown, login) => shown.replaceAll(login, `$1${HIDDEN}`), text)
      .replaceAll(KEY_BLOCK, HIDDEN)
      .replaceAll(COOKIE, (_all, quote?: string, quoted?: string, bare?: string) =>
        quote === undefined ? `${bare}${HIDDEN}` : `${quote}${quoted}${HIDDEN}`,
      )
      .replaceAll(COOKIE_FLAG, `$1${HIDDEN}`)
      .replaceAll(COOKIE_NAMED, `$1${HIDDEN}`)
      .replaceAll(ASSIGNED, `$1${HIDDEN}`)
      .replaceAll(FLAG, `$1${HIDDEN}`)
      .replaceAll(SHORT_FLAG, `$1${HIDDEN}`),
    SECRET_SHAPES,
  )
    .replaceAll("[redacted]", HIDDEN)
    .replaceAll(LONG_RUN, (run) => (looksRandom(run) && !COMMIT.test(run) ? HIDDEN : run));
