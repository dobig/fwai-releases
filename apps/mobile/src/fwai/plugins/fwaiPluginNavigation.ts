// fwai: the loads a plugin WebView lets through, judged by URL alone. Android reports nested frames
// as top-level, so `isTopFrame` cannot tell the relay from the plugin or its frames: every load must
// be one of these, wherever it happens.

/** Whether an origin with a scheme, as a manifest's `frameDomains` lists it, covers `target`. */
function frameDomainCovers(domain: string, target: URL): boolean {
  const match = /^([a-z][a-z0-9+.-]*):\/\/(\*\.)?([^/:]+)(?::(\d+))?\/?$/i.exec(domain.trim());
  if (match === null) return false;
  const [, scheme, wildcard, host, port] = match;
  if (`${scheme!.toLowerCase()}:` !== target.protocol) return false;
  const targetHost = target.hostname.toLowerCase();
  const domainHost = host!.toLowerCase();
  const hostMatches =
    wildcard === undefined ? targetHost === domainHost : targetHost.endsWith(`.${domainHost}`);
  return hostMatches && (port === undefined ? target.port === "" : target.port === port);
}

export function fwaiPluginLoadAllowed(
  url: string,
  allowed: {
    /** The signed plugin document; its query (the color scheme) may differ. */
    readonly documentUrl: string;
    /** The approved revision's `approvedCsp.frameDomains`. */
    readonly frameDomains: ReadonlyArray<string>;
  },
): boolean {
  if (url === "about:blank" || url === "about:srcdoc" || url.startsWith("blob:")) return true;
  let target: URL;
  let document: URL;
  try {
    target = new URL(url);
    document = new URL(allowed.documentUrl);
  } catch {
    return false;
  }
  if (target.origin === document.origin && target.pathname === document.pathname) return true;
  return allowed.frameDomains.some((domain) => frameDomainCovers(domain, target));
}
