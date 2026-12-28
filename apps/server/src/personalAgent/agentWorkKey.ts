// fwai: the key a colleague's request works under on this computer, in its thread and command ids.
/** Thread, command and task ids carry the reset count once a request went back to pending. */
export const agentWorkKey = (requestId: string, resetCount: number) =>
  resetCount === 0 ? requestId : `${requestId}~${resetCount}`;

/** The request id and reset count a work key names. */
export const parseAgentWorkKey = (key: string) => {
  const at = key.lastIndexOf("~");
  if (at < 0) return { requestId: key, resetCount: 0 };
  const resetCount = Number(key.slice(at + 1));
  return Number.isInteger(resetCount) && resetCount > 0
    ? { requestId: key.slice(0, at), resetCount }
    : { requestId: key, resetCount: 0 };
};
