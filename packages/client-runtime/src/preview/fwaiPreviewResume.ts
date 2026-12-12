// oxlint-disable effecttsgo/crypto-random-uuid, effecttsgo/global-date, effecttsgo/global-random -- This browser and WebView transport runs without an Effect runtime.
const resumeIds = new Map<string, string>();

// randomUUID is missing outside secure contexts, such as a server reached over plain http.
const newResumeId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * One id per tab for as long as this app runs. A stream that reconnects, or a view that
 * remounts, sends it again and takes back the control its last connection held.
 */
export const fwaiPreviewResumeId = (threadId: string, tabId: string): string => {
  const key = JSON.stringify([threadId, tabId]);
  let resumeId = resumeIds.get(key);
  if (resumeId === undefined) {
    resumeId = newResumeId();
    resumeIds.set(key, resumeId);
  }
  return resumeId;
};
