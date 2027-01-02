// fwai: what fwai Bot writes when a turn nobody asked for has nothing for its user. A model asked to
// write nothing at all says so instead ("No new files."), so it is given something to write; the
// server takes it out before anything is stored or sent. In Markdown it is a link definition, which
// draws nothing, should one ever get through.
export const QUIET_REPLY = "[nothing-to-say]: #";

/**
 * The reply without the mark: empty when it was all there is. While it is still being written a
 * beginning of the mark is held back too, so that no client shows it for a moment. Only the mark
 * itself counts: whatever else the reply says stays, however little that is.
 */
export function withoutQuietReply(text: string, streaming: boolean): string {
  const at = text.trimEnd().lastIndexOf("\n") + 1;
  const last = text
    .slice(at)
    .trim()
    .replace(/^`(.*)`$/u, "$1");
  const marked =
    last === QUIET_REPLY ||
    (streaming && last !== "" && QUIET_REPLY.startsWith(last.replace(/^`/u, "")));
  return marked ? text.slice(0, at).trimEnd() : text;
}
