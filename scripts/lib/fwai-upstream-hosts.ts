// fwai-brand-ignore-file: the hosts and allowed strings spell upstream's names on purpose.
// fwai: finds upstream's account and hosted-service hosts (Clerk, T3 Chat, t3.codes) in built
// output's string literals. fwai's clients, server and relay must not call them; the strings
// that remain are listed here with the reason none of them becomes a request.

const UPSTREAM_HOST =
  /(?<![\w.-])(?:[a-z0-9-]+\.)*(?:clerk\.com|clerk\.dev|clerk\.accounts\.dev|accounts\.dev|clerkstage\.dev|t3\.chat|t3\.codes|t3\.gg)(?![\w-])/gi;

export interface AllowedUpstreamHost {
  readonly pattern: RegExp;
  readonly reason: string;
}

export const ALLOWED_UPSTREAM_HOSTS: ReadonlyArray<AllowedUpstreamHost> = [
  {
    pattern: /^https:\/\/t3\.codes\/schema\/t3\.json$/,
    reason: "t3.json schema $id: an identifier inside the schema, never fetched",
  },
  {
    pattern: /See https:\/\/t3\.codes for documentation\./,
    reason: "t3.json schema description text",
  },
  {
    pattern:
      /^URL of the JSON Schema for this file, typically "https:\/\/t3\.codes\/schema\/t3\.json"\.$/,
    reason: "t3.json schema description text naming the schema $id",
  },
  {
    pattern: /^Outside MCP clients get app\.t3\.codes thread links$/,
    reason: "log text; the fallback link is DEFAULT_HOSTED_APP_URL (fwai's hosted app)",
  },
  {
    pattern: /^Remote: phones, other computers, app\.t3\.codes$/,
    reason: "policy template label text",
  },
  {
    pattern: /\(app\.t3\.codes\)/,
    reason: "`t3 triage` prompt text; triage is not registered in fwai's CLI",
  },
  {
    pattern: /^https:\/\/t3\.chat\/settings\/subscription$/,
    reason:
      "T3 Chat upgrade link, rendered only for a linked T3 Chat plan; the client reports T3 Chat unavailable (fwaiT3ChatOff)",
  },
  {
    pattern: /(?<![/\w.-])t3\.chat(?![/\w-])/,
    reason: "the site named in copy of the unregistered T3 Chat page, not a URL",
  },
];

export interface UpstreamHostHit {
  readonly host: string;
  readonly text: string;
  readonly reason: string | null;
}

/** Hosts in one string literal, each with the reason it is allowed or null when it is not. */
export function upstreamHostHits(text: string): ReadonlyArray<UpstreamHostHit> {
  const hits: Array<UpstreamHostHit> = [];
  for (const match of text.matchAll(UPSTREAM_HOST)) {
    const allowed = ALLOWED_UPSTREAM_HOSTS.find(({ pattern }) => pattern.test(text));
    hits.push({ host: match[0].toLowerCase(), text, reason: allowed?.reason ?? null });
  }
  return hits;
}

export const UPSTREAM_HOST_QUICK_CHECK = /clerk|accounts\.dev|t3\.(?:chat|codes|gg)/i;
