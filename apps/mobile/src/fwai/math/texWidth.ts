/**
 * A generous estimate of how wide TeX renders, in ems of the formula's font size. It errs wide: a
 * formula that is moved onto its own line needlessly still reads well, a truncated one does not.
 */
export function estimateTexWidthEm(tex: string): number {
  return new TexWidth(tex).rows(undefined);
}

const BINARY = new Set(
  "pm mp times cdot div ast star circ bullet cup cap wedge vee land lor oplus ominus otimes odot setminus uplus sqcup sqcap amalg".split(
    " ",
  ),
);
const RELATION = new Set(
  "le leq ge geq neq ne approx equiv sim simeq cong propto to gets in notin ni subset subseteq supset supseteq mid nmid parallel perp ll gg prec preceq succ succeq models vdash dashv asymp doteq triangleq coloneqq".split(
    " ",
  ),
);
const ARROW = new Set(
  "rightarrow leftarrow Rightarrow Leftarrow leftrightarrow Leftrightarrow mapsto longrightarrow longleftarrow Longrightarrow Longleftarrow longleftrightarrow Longleftrightarrow longmapsto implies impliedby iff hookrightarrow hookleftarrow uparrow downarrow rightleftharpoons xrightarrow xleftarrow".split(
    " ",
  ),
);
const BIG_OPERATOR = new Set(
  "sum prod coprod int iint iiint oint bigcup bigcap bigoplus bigotimes bigodot bigvee bigwedge bigsqcup biguplus".split(
    " ",
  ),
);
const FUNCTION = new Set(
  "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp lim limsup liminf max min sup inf det deg dim gcd hom ker arg Pr mod bmod pmod".split(
    " ",
  ),
);
const DOTS = new Set("cdots ldots dots dotsb dotsc dotsm dotsi vdots ddots".split(" "));
const ACCENT = new Set(
  "vec hat bar tilde dot ddot overline underline widehat widetilde overrightarrow overleftarrow mathring check breve acute grave underbrace overbrace boxed phantom".split(
    " ",
  ),
);
const STYLE = new Set(
  "mathrm mathbf mathit mathsf mathtt mathbb mathcal mathfrak mathscr boldsymbol bm mathnormal".split(
    " ",
  ),
);
const TEXT = new Set(
  "text textrm textbf textit textsf texttt textnormal mbox hbox operatorname".split(" "),
);
const FRACTION = new Set("frac dfrac tfrac cfrac binom dbinom tbinom".split(" "));
const NO_WIDTH = new Set(
  "left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits nonumber notag".split(
    " ",
  ),
);
const SPACE: Readonly<Record<string, number>> = {
  ",": 0.17,
  ":": 0.22,
  ">": 0.22,
  ";": 0.28,
  " ": 0.33,
  "!": 0,
  quad: 1,
  qquad: 2,
  enspace: 0.5,
  thinspace: 0.17,
  medspace: 0.22,
  thickspace: 0.28,
};

const SCRIPT_SCALE = 0.7;

/** Braces nested deeper than this end the estimate rather than the stack. */
const MAX_DEPTH = 64;

class TexWidth {
  private at = 0;
  private depth = 0;
  constructor(private readonly tex: string) {}

  /**
   * Atoms up to `close` (or the end; `"end"` closes at `\\end{…}`); `\\` starts a row, and the
   * widest row counts.
   */
  rows(close: string | undefined): number {
    if (++this.depth > MAX_DEPTH) {
      this.at = this.tex.length;
      return 0;
    }
    let widest = 0;
    let row = 0;
    let lastScript = -1;
    while (this.at < this.tex.length) {
      this.skipSpace();
      const char = this.tex[this.at];
      if (char === undefined) break;
      if (char === close) {
        this.at += 1;
        break;
      }
      if (close === "end" && this.tex.startsWith("\\end", this.at)) {
        this.at += 4;
        this.rawGroup();
        break;
      }
      if (char === "\\" && this.tex[this.at + 1] === "\\") {
        this.at += 2;
        widest = Math.max(widest, row);
        row = 0;
        lastScript = -1;
        continue;
      }
      if (char === "^" || char === "_") {
        this.at += 1;
        const script = this.atom() * SCRIPT_SCALE;
        // A superscript and a subscript on one base stack: only the wider one adds width.
        row += lastScript >= 0 ? Math.max(0, script - lastScript) : script;
        lastScript = lastScript >= 0 ? Math.max(script, lastScript) : script;
        continue;
      }
      lastScript = -1;
      row += this.atom();
    }
    this.depth -= 1;
    return Math.max(widest, row);
  }

  private atom(): number {
    this.skipSpace();
    const char = this.tex[this.at];
    if (char === undefined) return 0;
    if (char === "{") {
      this.at += 1;
      return this.rows("}");
    }
    if (char === "\\") return this.command();
    this.at += 1;
    return charWidth(char);
  }

  private command(): number {
    const name = /^\\([A-Za-z]+|.?)/.exec(this.tex.slice(this.at))?.[1] ?? "";
    this.at += 1 + name.length;
    if (name in SPACE) return SPACE[name]!;
    if (name === "begin") return this.environment(this.rawGroup());
    if (name === "end") {
      this.rawGroup();
      return 0;
    }
    if (NO_WIDTH.has(name)) return 0;
    if (FRACTION.has(name)) return Math.max(this.atom(), this.atom()) + 0.24;
    if (name === "sqrt") {
      this.optional();
      return this.atom() + 0.85;
    }
    if (ACCENT.has(name) || STYLE.has(name)) return this.atom() + (name === "boxed" ? 0.4 : 0);
    if (TEXT.has(name)) return textWidth(this.rawGroup());
    if (name === "color") {
      this.rawGroup();
      return 0;
    }
    if (name === "textcolor") {
      this.rawGroup();
      return this.atom();
    }
    if (name === "stackrel" || name === "overset" || name === "underset") {
      const label = this.atom() * SCRIPT_SCALE;
      return Math.max(label, this.atom());
    }
    if (BINARY.has(name)) return 1.2;
    if (RELATION.has(name)) return 1.3;
    if (ARROW.has(name)) return 1.8;
    if (BIG_OPERATOR.has(name)) return 1.6;
    if (DOTS.has(name)) return 1.4;
    if (FUNCTION.has(name)) return name.length * 0.5 + 0.17;
    if (name === "infty") return 1;
    if (name.length <= 1) return 0.5;
    return 0.8;
  }

  /** A matrix or aligned block: its rows are its own, and only its widest one adds width. */
  private environment(name: string): number {
    if (name === "array" || name === "subarray") this.rawGroup();
    const delimiters = /^[pbBvV]matrix\*?$|^cases$/.test(name) ? 0.8 : 0;
    return this.rows("end") + delimiters;
  }

  /** A `{...}` group as written, or the next character when there is no brace. */
  private rawGroup(): string {
    this.skipSpace();
    if (this.tex[this.at] !== "{") return this.tex[this.at++] ?? "";
    let depth = 0;
    const start = this.at + 1;
    for (; this.at < this.tex.length; this.at += 1) {
      const char = this.tex[this.at];
      if (char === "\\") this.at += 1;
      else if (char === "{") depth += 1;
      else if (char === "}" && --depth === 0) break;
    }
    const value = this.tex.slice(start, this.at);
    this.at += 1;
    return value;
  }

  private optional() {
    this.skipSpace();
    if (this.tex[this.at] !== "[") return;
    const end = this.tex.indexOf("]", this.at);
    this.at = end === -1 ? this.tex.length : end + 1;
  }

  private skipSpace() {
    while (/\s/.test(this.tex[this.at] ?? "")) this.at += 1;
  }
}

function charWidth(char: string): number {
  if (/\s/.test(char)) return 0;
  if (/[a-z]/.test(char)) return 0.55;
  if (/[A-Z]/.test(char)) return 0.75;
  if (/[0-9]/.test(char)) return 0.5;
  if ("+-*".includes(char)) return 1.2;
  if ("=<>".includes(char)) return 1.3;
  if (":".includes(char)) return 0.8;
  if ("()[]|/".includes(char)) return 0.45;
  if (",;".includes(char)) return 0.45;
  if (".!'".includes(char)) return 0.3;
  if (char === "~") return 0.33;
  // An alignment or matrix column: matrices put a gap there.
  if (char === "&") return 1;
  if (char === "}") return 0;
  return 1;
}

function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += /\s/.test(char) ? 0.3 : /[\x21-\x7e]/.test(char) ? 0.55 : 1;
  return width;
}
