import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth"; // fwai:

/**
 * fwai's legal pages are served by the hosted web app (apps/web/public); a build can point
 * EXPO_PUBLIC_MARKETING_SITE_URL at another site serving /legal and /privacy-policy.
 */
function resolveMarketingSiteUrl(override: string | undefined): URL | null {
  const value = override?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }

    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    return url;
  } catch {
    return null;
  }
}

const MARKETING_SITE_URL = resolveMarketingSiteUrl(
  process.env.EXPO_PUBLIC_MARKETING_SITE_URL || DEFAULT_HOSTED_APP_URL, // fwai:
);

function marketingSiteDocumentUrl(path: string): string | null {
  return MARKETING_SITE_URL ? new URL(path, MARKETING_SITE_URL).toString() : null;
}

export const PRIVACY_POLICY_URL = marketingSiteDocumentUrl("privacy-policy"); // fwai: sign-up
const SECURITY_POLICY_URL = marketingSiteDocumentUrl("security-policy");
export const TERMS_OF_SERVICE_URL = marketingSiteDocumentUrl("terms-of-service"); // fwai: sign-up
export const LEGAL_URL = marketingSiteDocumentUrl("legal");

const ALLOWED_LEGAL_DOCUMENT_URLS = [
  LEGAL_URL,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  SECURITY_POLICY_URL,
] as const;

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.flatMap((url) =>
    url === null ? [] : [webDocumentIdentity(url)],
  ).filter((value): value is string => value !== null),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
