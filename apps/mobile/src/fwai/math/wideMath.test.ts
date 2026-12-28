import { describe, expect, it } from "vite-plus/test";

import { mathRenderingOn } from "./mathRendering";
import { estimateTexWidthEm } from "./texWidth";
import { markdownWithWideMathBlocks } from "./wideMath";

/** About a phone's reply width at the default text size, in ems. */
const PHONE = 22;
const SUM = "a_1 + a_2 + a_3 + a_4 + a_5 + a_6 + a_7 + a_8 + a_9 + a_{10} + a_{11} + a_{12}";
const BINOMIAL =
  "(a+b)^6 = a^6 + 6a^5b + 15a^4b^2 + 20a^3b^3 + 15a^2b^4 + 6ab^5 + b^6 + 0 \\cdot (a^7 + b^7 + c^7)";
const TAYLOR =
  "\\sin x = x - \\frac{x^3}{3!} + \\frac{x^5}{5!} - \\frac{x^7}{7!} + \\frac{x^9}{9!} - \\frac{x^{11}}{11!} + \\frac{x^{13}}{13!} - \\frac{x^{15}}{15!} + \\cdots";

describe("markdownWithWideMathBlocks", () => {
  it.each([
    [
      "a wide formula in a sentence, text above and below",
      `展开后得到 $${BINOMIAL}$，这就是二项式定理的一个例子。`,
      `展开后得到\n\n$$ ${BINOMIAL} $$\n\n，这就是二项式定理的一个例子。`,
    ],
    [
      "a `$$` formula in a list item, the list continuing",
      `- 正弦的泰勒展开：\n\n  $$${TAYLOR}$$\n- 余弦`,
      `- 正弦的泰勒展开：\n\n$$ ${TAYLOR} $$\n\n- 余弦`,
    ],
    [
      "an ordered list, numbered on after the formula",
      `1. 一\n2. 计算 $${SUM}$，得到\n   - 子项\n3. 三\n4. 四`,
      `1. 一\n2. 计算\n\n$$ ${SUM} $$\n\n，得到\n\n- 子项\n\n<!-- -->\n\n3. 三\n4. 四`,
    ],
    [
      "a lazily numbered list",
      `1. 一\n1. $$\n   ${SUM}\n   $$\n1. 三`,
      `1. 一\n\n$$ ${SUM} $$\n\n3. 三`,
    ],
    [
      "a nested list",
      `- 外\n  - 内 $${SUM}$ 尾\n  - 内二\n- 外二`,
      `- 外\n  - 内\n\n$$ ${SUM} $$\n\n尾\n\n- 内二\n\n<!-- -->\n\n- 外二`,
    ],
    [
      "a quote, continuing after the formula",
      `> 引用 $${SUM}$ 后文\n> 第二行\n\n外面`,
      `> 引用\n\n$$ ${SUM} $$\n\n> 后文\n> 第二行\n\n外面`,
    ],
    [
      "bold text around the formula",
      `**结论 $${SUM}$ 成立**`,
      `**结论**\n\n$$ ${SUM} $$\n\n**成立**`,
    ],
    [
      "a formula that opened its item, without turning the line above into a heading",
      `说明：\n- $${SUM}$\n- 下一项`,
      `说明：\n\n$$ ${SUM} $$\n\n- 下一项`,
    ],
    [
      "each of two formulas in one paragraph",
      `x $${SUM}$ y \\(${SUM}\\) z`,
      `x\n\n$$ ${SUM} $$\n\ny\n\n$$ ${SUM} $$\n\nz`,
    ],
    ["a top-level `$$` between words", `前 $$${SUM}$$ 后`, `前\n\n$$ ${SUM} $$\n\n后`],
  ])("moves %s", (_, markdown, expected) => {
    expect(markdownWithWideMathBlocks(markdown, PHONE)).toBe(expected);
  });

  it.each([
    ["a short formula", "面积是 $\\pi r^2$，周长是 $2\\pi r$。"],
    ["a top-level block, which already scrolls", `前文\n\n$$\n${BINOMIAL}\n$$\n\n后文`],
    ["a top-level `$$` on its own line", `前文\n$$${BINOMIAL}$$\n后文`],
    ["a top-level `\\[` block", `\\[\n${BINOMIAL}\n\\]`],
    ["an unclosed formula, as a reply streams", `展开后得到 $${BINOMIAL}`],
    ["an unclosed `$$` in a list", `- 展开：\n\n  $$${BINOMIAL}`],
    ["dollars in code", `\`$${SUM}$\`\n\n\`\`\`\n$${SUM}$\n\`\`\``],
    ["a formula in a table", `| 式 |\n| --- |\n| $${SUM}$ |`],
    ["prices and shell variables", "$5 和 $10，$HOME/$PATH，$PATH:$HOME/bin"],
    ["dollars md4c does not pair", `a$${SUM}$b`],
    ["a formula in a heading", `## 结果 $${SUM}$`],
    ["a formula in a link", `[见 $${SUM}$](https://example.com)`],
    ["text without math", "Just text, no formulas at all."],
  ])("leaves %s", (_, markdown) => {
    expect(markdownWithWideMathBlocks(markdown, PHONE)).toBe(markdown);
  });

  it("judges by the width it is given, as a group chat row is narrower than a reply", () => {
    const markdown = "所以 $x_1 + x_2 + x_3 + x_4 + x_5 = 15$ 成立";
    expect(markdownWithWideMathBlocks(markdown, PHONE)).toBe(markdown);
    expect(markdownWithWideMathBlocks(markdown, 10)).toBe(
      "所以\n\n$$ x_1 + x_2 + x_3 + x_4 + x_5 = 15 $$\n\n成立",
    );
  });

  it("leaves room for a list's marker", () => {
    const formula = "x_1 + x_2 + x_3 + x_4 + x_5 + x_6 + x_7 + x_8 = 36";
    expect(markdownWithWideMathBlocks(`所以 $${formula}$`, 20)).toBe(`所以 $${formula}$`);
    expect(markdownWithWideMathBlocks(`- 所以 $${formula}$`, 20)).toBe(
      `- 所以\n\n$$ ${formula} $$\n`,
    );
  });

  it("drops a TeX comment, as md4c joins a formula's lines into one", () => {
    expect(markdownWithWideMathBlocks(`- $$\n  ${SUM} % sum\n  + b\n  $$`, PHONE)).toBe(
      `$$ ${SUM} + b $$\n`,
    );
  });

  it.each([
    ["a term", `其中 $${SUM}$ + c 为常数`, `其中\n\n$$ ${SUM} $$\n\n\\+ c 为常数`],
    ["a heading mark", `见 $${SUM}$ # 注`, `见\n\n$$ ${SUM} $$\n\n\\# 注`],
    ["a number", `第 $${SUM}$ 1. 项`, `第\n\n$$ ${SUM} $$\n\n1\\. 项`],
  ])("keeps text after a formula starting with %s a paragraph", (_, markdown, expected) => {
    expect(markdownWithWideMathBlocks(markdown, PHONE)).toBe(expected);
  });

  it("keeps a dash line before a formula from underlining the line above", () => {
    expect(markdownWithWideMathBlocks(`前文\n--- $${SUM}$`, PHONE)).toBe(
      `前文\n\\---\n\n$$ ${SUM} $$\n`,
    );
  });

  it("rewrites only the blocks with wide formulas", () => {
    const untouched = "前文 $x$\n\n- 一\n- 二";
    expect(markdownWithWideMathBlocks(`${untouched}\n\n中间 $${SUM}$ 后\n\n结尾`, PHONE)).toBe(
      `${untouched}\n\n中间\n\n$$ ${SUM} $$\n\n后\n\n结尾`,
    );
  });
});

describe("estimateTexWidthEm", () => {
  it("counts the text on both sides of a matrix, whose rows are its own", () => {
    const matrix = "\\begin{pmatrix}a\\\\b\\end{pmatrix}";
    expect(estimateTexWidthEm(`${SUM} = ${matrix} + ${SUM}`)).toBeGreaterThan(
      2 * estimateTexWidthEm(SUM),
    );
  });

  it("counts a matrix's widest row, not its rows end to end", () => {
    const matrix = `\\begin{pmatrix} ${SUM} \\\\ ${SUM} \\end{pmatrix}`;
    expect(estimateTexWidthEm(matrix)).toBeLessThan(1.5 * estimateTexWidthEm(SUM));
  });
});

describe("mathRenderingOn", () => {
  it("renders on a device that never set Render math, and stays off once turned off", () => {
    expect(mathRenderingOn(undefined)).toBe(true);
    expect(mathRenderingOn({})).toBe(true);
    expect(mathRenderingOn({ mathRenderingEnabled: true })).toBe(true);
    expect(mathRenderingOn({ mathRenderingEnabled: false })).toBe(false);
  });
});
