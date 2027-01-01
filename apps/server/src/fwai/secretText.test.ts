import { assert, it } from "@effect/vitest";

import { isSecretFile } from "./secretFiles.ts";
import { withoutSecrets } from "./secretText.ts";

// All made up, and put together here so that the scan for real ones passes over them.
const CURL = "curl";
const KEY_LINE = (edge: "BEGIN" | "END", kind: string) => `-----${edge} ${kind} PRIVATE KEY-----`;

it("hides what looks like a secret in a command, and nothing the user has to see", () => {
  const key = ["sk", "live0123456789abcdef"].join("-");
  for (const [text, shown] of [
    ["npm test && cat /work/shop/web/a.txt", "npm test && cat /work/shop/web/a.txt"],
    ["DB_PASSWORD=hunter2 node migrate.js", "DB_PASSWORD=[hidden] node migrate.js"],
    [
      `${CURL} -H 'Authorization: Bearer abc.def' https://x.io`,
      `${CURL} -H 'Authorization: Bearer [hidden]' https://x.io`,
    ],
    ["login --token abc123 --user bob", "login --token [hidden] --user bob"],
    [`${CURL} -u bob:hunter2 https://x.io`, `${CURL} -u bob:[hidden] https://x.io`],
    [`${CURL} --user bob:hunter2 https://x.io`, `${CURL} --user bob:[hidden] https://x.io`],
    [
      `${CURL} -s --user "bob:pass word" https://x.io`,
      `${CURL} -s --user "bob:[hidden]" https://x.io`,
    ],
    [`${CURL} --proxy-user=bob:pw https://x.io`, `${CURL} --proxy-user=bob:[hidden] https://x.io`],
    [`${CURL} -su 'bob:it is 1' https://x.io`, `${CURL} -su 'bob:[hidden]' https://x.io`],
    [`${CURL} -ubob:hunter2 https://x.io`, `${CURL} -ubob:[hidden] https://x.io`],
    [
      `${CURL} --user="bob:my secret pass" https://x.io`,
      `${CURL} --user="bob:[hidden]" https://x.io`,
    ],
    [`${CURL} -u"bob:my pass" https://x.io`, `${CURL} -u"bob:[hidden]" https://x.io`],
    [`${CURL} -u "bob:it's 1" https://x.io`, `${CURL} -u "bob:[hidden]" https://x.io`],
    [`${CURL} -u 'bob:say "1" now' https://x.io`, `${CURL} -u 'bob:[hidden]' https://x.io`],
    [`${CURL} -u bob:'my pass' https://x.io`, `${CURL} -u bob:[hidden] https://x.io`],
    [`${CURL} -u :KEY123 https://x.io`, `${CURL} -u :[hidden] https://x.io`],
    [
      "git show 3f2a9c1be04d57e86a1f0c9b2d4e6f8a0b1c2d3e",
      "git show 3f2a9c1be04d57e86a1f0c9b2d4e6f8a0b1c2d3e",
    ],
    [`${CURL} -H Cookie:sid=abc https://x.io/a`, `${CURL} -H Cookie:[hidden] https://x.io/a`],
    [`${CURL} -u "$USER:$PASS" https://x.io`, `${CURL} -u "$USER:$PASS" https://x.io`],
    ["sudo -u bob ls /work", "sudo -u bob ls /work"],
    [
      `${CURL} -H 'Cookie: sid=abc; theme=dark; auth=xyz' https://x.io`,
      `${CURL} -H 'Cookie: [hidden]' https://x.io`,
    ],
    [
      "GET / HTTP/1.1\nCookie: a=1; b=2\nHost: x.io",
      "GET / HTTP/1.1\nCookie: [hidden]\nHost: x.io",
    ],
    [`${CURL} -b "sid=abc; auth=xyz" https://x.io`, `${CURL} -b [hidden] https://x.io`],
    [`${CURL} --cookie sid=abc https://x.io`, `${CURL} --cookie [hidden] https://x.io`],
    [`${CURL} -b cookies.txt https://x.io`, `${CURL} -b cookies.txt https://x.io`],
    ["SESSION_COOKIE=abc node a.js", "SESSION_COOKIE=[hidden] node a.js"],
    ["sshpass -p 'my pass' ssh bob@x.io", "sshpass -p [hidden] ssh bob@x.io"],
    ["sshpass -v -phunter2 ssh -p 22 x.io", "sshpass -v -p[hidden] ssh -p 22 x.io"],
    ["sshpass -f pw.txt ssh -p 22 x.io", "sshpass -f pw.txt ssh -p 22 x.io"],
    ["redis-cli -h x.io -a hunter2 ping", "redis-cli -h x.io -a [hidden] ping"],
    ["redis-cli ping; ls -a /work", "redis-cli ping; ls -a /work"],
    [
      `echo '${KEY_LINE("BEGIN", "RSA")}\nMIIab\ncd==\n${KEY_LINE("END", "RSA")}' > /work/a`,
      "echo '[hidden]' > /work/a",
    ],
    [`cat <<X\n${KEY_LINE("BEGIN", "OPENSSH")}\nb3Blbn`, "cat <<X\n[hidden]"],
    ["git clone https://bob:pw@x.io/a.git", "git clone [hidden]"],
    [`echo ${key}`, "echo [hidden]"],
    ["deploy --token $TOKEN", "deploy --token $TOKEN"],
    ['{"apiKey": "abc", "name": "shop"}', '{"apiKey": [hidden], "name": "shop"}'],
  ] as const) {
    assert.equal(withoutSecrets(text), shown);
  }
});

it("tells a file that holds a secret by its name, and none that only speaks of one", () => {
  const secret = [
    "certs/Server.PEM",
    "a.key",
    "a.p12",
    "a.PFX",
    "a.jks",
    "release.keystore",
    "vault.kdbx",
    "putty.ppk",
    "office.ovpn",
    "id_rsa",
    "keys/ID_ED25519",
    "id_ecdsa.bak",
    "credentials",
    "aws-credentials.json",
    "Secrets.yaml",
    "secrets.production.toml",
    "service-account.json",
    "serviceAccountKey.json",
    "client_secret_12-ab.apps.googleusercontent.com.json",
    "tokens.json",
    "auth-token.txt",
    "session_cookies.json",
    "Cookies.txt",
    "env",
    "prod.env",
    "config/.ENV.local",
    "env.production",
    "key.properties",
    "C:\\work\\secrets.ini",
    "private_key_prod.txt",
    "kubeconfig-staging.yaml",
    "server.pem.bak",
    "a.key.old",
    "secrets.json.enc",
    "codex/auth.json",
    ".netrc",
    ".htpasswd",
    ".npmrc",
    ".pypirc",
    ".pgpass",
    "token_ci",
    "credentials_2026.json",
    "/Users/bob/.ssh/config",
    "/Users/bob/.fwai/secrets/note.md",
  ];
  const harmless = [
    "docs/secrets.md",
    "token-usage.csv",
    "cookie-policy.txt",
    "design-tokens.json",
    "tokens.css",
    "src/token.ts",
    "env.d.ts",
    "env.ts",
    "environment.md",
    "keyboard.json",
    "monkey.txt",
    "password-reset.md",
    "docs/标语.md",
    "secret-santa.xlsx",
    "credentials.md",
    "token_usage.csv",
    "private_key.ts",
    "notes.md.bak",
  ];
  assert.deepEqual(
    secret.filter((file) => !isSecretFile(file)),
    [],
  );
  assert.deepEqual(harmless.filter(isSecretFile), []);
});
