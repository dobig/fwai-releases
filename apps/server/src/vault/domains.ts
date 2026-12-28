// fwai: domain binding for vault entries. A domain covers its registrable domain from the
// Public Suffix List (private section included, so `alice.github.io` never covers `bob.github.io`).
import { parse } from "tldts";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1"]);

const parseHost = (input: string) =>
  parse(input.trim().replace(/^\*\./, ""), {
    allowPrivateDomains: true,
  });

/** The host of a domain or URL as typed by a user, lowercased, or null if it has none. */
export function normalizeDomain(input: string): string | null {
  return parseHost(input).hostname ?? null;
}

/**
 * The unit a domain binds to: its registrable domain, or the exact host for loopback names and IP
 * addresses. Null for a bare public suffix such as `com` or `github.io`, which binds nothing.
 */
export function registrableDomain(input: string): string | null {
  const parsed = parseHost(input);
  if (parsed.hostname === null) return null;
  if (parsed.isIp || LOOPBACK_HOSTS.has(parsed.hostname)) return parsed.hostname;
  return parsed.domain ?? null;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  const bound = registrableDomain(domain);
  return bound !== null && registrableDomain(host) === bound;
}

/** `https`, or `http` on a loopback host. */
function isSecureOrigin(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.replace(/^\[|\]$/g, ""));
}

/** Whether a value bound to `domains` may be typed into a page at `url`. No domains: never. */
export function originAllowed(domains: ReadonlyArray<string>, url: string): boolean {
  if (domains.length === 0 || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  if (!isSecureOrigin(parsed)) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  return domains.some((domain) => hostMatchesDomain(host, domain));
}

/**
 * Where a one-time ref may be typed into pages: any site, the given domains, nowhere until the
 * user confirms one (an entry without domains), or nowhere (a card with fields). "Any site" still
 * requires https.
 */
export type FillSite =
  | { readonly type: "any" }
  | { readonly type: "domains"; readonly domains: ReadonlyArray<string> }
  | { readonly type: "unconfirmed" }
  | { readonly type: "none" };

/** Whether a ref bound to `site` may be typed into the page at `url`, and if not, why. */
export function fillSiteCheck(
  site: Extract<FillSite, { readonly type: "any" | "domains" }>,
  url: string,
): "allowed" | "not_https" | "mismatch" {
  if (!URL.canParse(url)) return "mismatch";
  if (!isSecureOrigin(new URL(url))) return "not_https";
  if (site.type === "any") return "allowed";
  return originAllowed(site.domains, url) ? "allowed" : "mismatch";
}

/** The host a user typed for a site, if it names one a value can be bound to. */
export function bindableSite(input: string): string | null {
  const host = normalizeDomain(input);
  return host !== null && registrableDomain(host) !== null ? host : null;
}

/** Whether `url` is an http(s) page. */
export function isWebPage(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol } = new URL(url);
  return protocol === "https:" || protocol === "http:";
}

/** The host of an http(s) page, for binding a value to the page it was asked on. */
export function pageSite(url: string): string | null {
  if (!isWebPage(url)) return null;
  return bindableSite(new URL(url).hostname.replace(/^\[|\]$/g, ""));
}
