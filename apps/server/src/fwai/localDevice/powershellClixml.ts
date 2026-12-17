// fwai: Windows PowerShell started with `-EncodedCommand` serializes everything it writes to a
// redirected stderr (errors, warnings, progress) as CLIXML, whatever `-OutputFormat` says. This
// turns that back into the text a terminal shows, leaving any other stderr text as it came.

const HEADER = "#< CLIXML";
const OBJS_OPEN = '<Objs Version="';
const OBJS_CLOSE = "</Objs>";
/** Incomplete CLIXML held back past this is passed on as it is. */
const MAX_PENDING_CHARS = 256 * 1024;

const STRING_ELEMENT = /^<S S="([^"]*)"\s*(?:\/>|>([^<]*)<\/S>)/u;
const OBJ_TAG = /<Obj\b|<\/Obj>/gu;
const TO_STRING = /<ToString>([^<]*)<\/ToString>/u;
const STREAM_PREFIX: Record<string, string> = {
  warning: "WARNING: ",
  verbose: "VERBOSE: ",
  debug: "DEBUG: ",
};

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** XML entities, then the serializer's `_xHHHH_` escapes (`_x005F_` is a literal `_`). */
export function unescapeClixml(text: string): string {
  return text
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/giu, (match, hex, dec, name) => {
      if (name !== undefined) return ENTITIES[name] ?? match;
      return String.fromCodePoint(Number.parseInt(hex ?? dec, hex === undefined ? 10 : 16));
    })
    .replace(/_x([0-9a-f]{4})_/giu, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    );
}

/** The text of one `<S S="stream">` line: warnings and the like get the prefix a console shows. */
function streamLine(stream: string, value: string): string {
  const prefix = STREAM_PREFIX[stream.toLowerCase()];
  if (prefix === undefined) return value;
  return value.endsWith("\n") ? prefix + value : `${prefix + value}\r\n`;
}

/** Where the `<Obj>` starting at 0 ends, or -1 while it is incomplete. */
function objectEnd(text: string): number {
  let depth = 0;
  OBJ_TAG.lastIndex = 0;
  for (let match = OBJ_TAG.exec(text); match !== null; match = OBJ_TAG.exec(text)) {
    depth += match[0] === "</Obj>" ? -1 : 1;
    if (depth === 0) return match.index + match[0].length;
  }
  return -1;
}

const couldStart = (text: string, token: string) =>
  text.length < token.length ? token.startsWith(text) : text.startsWith(token);

/** How much of the end of `text` could still grow into the start of a CLIXML block. */
function heldTail(text: string): number {
  for (let length = Math.min(text.length, OBJS_OPEN.length - 1); length > 0; length--) {
    const tail = text.slice(-length);
    if (HEADER.startsWith(tail) || OBJS_OPEN.startsWith(tail)) return length;
  }
  return 0;
}

/** Streaming: `push` each decoded chunk of stderr, then `end` once it closes. */
export class PowerShellClixmlDecoder {
  private pending = "";
  private inside = false;

  push(text: string): string {
    this.pending += text;
    let out = "";
    while (this.pending.length > 0) {
      const step = this.inside ? this.element() : this.plain();
      if (step === null) break;
      out += step;
    }
    if (this.pending.length > MAX_PENDING_CHARS) {
      out += this.pending;
      this.pending = "";
      this.inside = false;
    }
    return out;
  }

  end(): string {
    const rest = this.pending;
    this.pending = "";
    this.inside = false;
    return rest;
  }

  /** Text up to the next CLIXML block; null when only a possible start of one is left. */
  private plain(): string | null {
    const text = this.pending;
    const start = text.search(/#< CLIXML|<Objs Version="/u);
    if (start === -1) {
      const held = heldTail(text);
      return held === text.length ? null : this.take(text.length - held);
    }
    if (start > 0) return this.take(start);
    if (text.startsWith(HEADER)) {
      const after = text.slice(HEADER.length);
      if (after === "" || after === "\r") return null;
      this.take(HEADER.length + (/^\r?\n/u.exec(after)?.[0].length ?? 0));
    }
    this.inside = true;
    return "";
  }

  /** One CLIXML element, or the text between elements; null while the element is incomplete. */
  private element(): string | null {
    const text = this.pending;
    const open = text.indexOf("<");
    if (open === -1) return this.take(text.length);
    if (open > 0) return this.take(open);
    if (text.startsWith(OBJS_CLOSE)) {
      this.take(OBJS_CLOSE.length);
      this.inside = false;
      return "";
    }
    if (text.startsWith("<Objs")) {
      const close = text.indexOf(">");
      if (close === -1) return null;
      this.take(close + 1);
      return "";
    }
    const string = STRING_ELEMENT.exec(text);
    if (string !== null) {
      this.take(string[0].length);
      return streamLine(string[1] ?? "", unescapeClixml(string[2] ?? ""));
    }
    if (/^<Obj\b/u.test(text)) {
      const end = objectEnd(text);
      if (end === -1) return null;
      const object = this.take(end);
      // Progress has no text; anything else shows as a console would show its string.
      const shown = /^<Obj S="progress"/u.test(object) ? undefined : TO_STRING.exec(object)?.[1];
      return shown === undefined ? "" : `${unescapeClixml(shown)}\r\n`;
    }
    if (["<S ", "<Obj", OBJS_CLOSE].some((token) => couldStart(text, token))) return null;
    // Not CLIXML: text something else wrote to stderr meanwhile.
    return this.take(1);
  }

  private take(length: number): string {
    const taken = this.pending.slice(0, length);
    this.pending = this.pending.slice(length);
    return taken;
  }
}
