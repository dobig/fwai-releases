// fwai: blob URLs for chat attachments, per store handle. Each handle owns a scope; closing the
// handle (account switch, switch off, delete, another tab) closes the scope, revokes its URLs and
// refuses new ones, so an answer that lands after the close mints nothing that would leak, and
// two engines in one page never shut each other out. No imports: the store module uses it too.

const URL_MAX = 100;

export interface ChatBlobScope {
  closed: boolean;
  readonly urls: Map<string, string>;
}

export const makeBlobScope = (): ChatBlobScope => ({ closed: false, urls: new Map() });

export function closeBlobScope(scope: ChatBlobScope) {
  scope.closed = true;
  for (const url of scope.urls.values()) URL.revokeObjectURL(url);
  scope.urls.clear();
}

const isScope = (scope: unknown): scope is ChatBlobScope =>
  typeof scope === "object" && scope !== null && (scope as ChatBlobScope).urls instanceof Map;

/** Null when the scope is closed or unknown: nothing is made that no one would revoke. */
export function blobUrl(scope: unknown, fileId: string, blob: Blob): string | null {
  if (!isScope(scope) || scope.closed) return null;
  const held = scope.urls.get(fileId);
  if (held !== undefined) {
    // Most recently used last.
    scope.urls.delete(fileId);
    scope.urls.set(fileId, held);
    return held;
  }
  const url = URL.createObjectURL(blob);
  scope.urls.set(fileId, url);
  while (scope.urls.size > URL_MAX) {
    const [oldest, oldUrl] = scope.urls.entries().next().value!;
    scope.urls.delete(oldest);
    URL.revokeObjectURL(oldUrl);
  }
  return url;
}
