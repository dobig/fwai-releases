// fwai: files that hold keys, passwords or sign-ins, told by their names alone. Those an agent makes
// are never listed as a result of its work, where they would be one click from being opened.

const KEY_FILE = /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx?|ppk|ovpn)$/u;
const SSH_KEY = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-]|$)/u;
/** `env`, `prod.env`, `.env.local`, `env.production`; a module called `env.ts` is code. */
const ENV_FILE =
  /(?:^|\.)env(?:$|\.(?!(?:[cm]?[jt]sx?|d|py|go|rb|rs|java|kt|swift|cs|php|vue|mdx?|html?|css)(?:\.|$)))/u;
const OTHERS =
  /^client_secret|^(?:key|keystore|signing)\.properties$|^auth\.json$|^[._]?(?:htpasswd|netrc|npmrc|pypirc|pgpass)$/u;
const WHAT = [
  String.raw`credentials?`,
  String.raw`secrets?`,
  String.raw`service[._-]?accounts?(?:[._-]?keys?)?`,
  String.raw`(?:auth|access|api|refresh|bearer|session)?[._-]?(?:tokens?|cookies?)`,
  String.raw`api[._-]?keys?`,
  String.raw`passwords?|passwd`,
].join("|");
/** Followed by nothing but which copy it is: `token-usage.csv` is a report. */
const COPY = String.raw`(?:[._-](?:prod(?:uction)?|staging|dev(?:elopment)?|test|local|live|backup|bak|old|new|copy|\d+))*`;
const CONFIG = String.raw`(?:\.(?:json[5c]?|ya?ml|toml|ini|conf|cfg|config|properties|xml|plist|txt|csv|db|sqlite3?|enc|bak))*`;
const HOLDS_SECRETS = new RegExp(`(?:^|[._-])(?:${WHAT})${COPY}${CONFIG}$`, "u");
/** `private_key_prod.txt`, `token_ci`; `token_usage.csv` is a report. */
const BEGINS_LIKE_ONE = new RegExp(
  String.raw`^(?:private[._-]?keys?|kubeconfig|(?:tokens?|credentials?)_(?!usage|count|limit|stat|report))[^.]*${CONFIG}$`,
  "u",
);
const SECRET_FOLDER = /(?:^|\/)(?:\.ssh|\.fwai\/secrets)\//u;
/** A copy holds what the file did. */
const SPARE = /(?:\.(?:bak|backup|old|orig|enc|gpg|age)|~)+$/u;
/** Colours and sizes. */
const DESIGN_TOKENS = /(?:design|theme|colou?r|style|ui)[._-]?tokens?(?:\.|$)/u;

/** Whether the file's name or folder, in any case, says that it holds a secret. */
export const isSecretFile = (file: string): boolean => {
  const path = file.replaceAll("\\", "/").normalize("NFKC").toLowerCase();
  const name = path.split("/").at(-1)!.replace(SPARE, "");
  return (
    SECRET_FOLDER.test(path) ||
    [KEY_FILE, SSH_KEY, ENV_FILE, OTHERS, BEGINS_LIKE_ONE].some((pattern) => pattern.test(name)) ||
    (HOLDS_SECRETS.test(name) && !DESIGN_TOKENS.test(name))
  );
};
