// fwai: Windows PowerShell's CLIXML stderr back to text, as samples from a real Windows 10 PC.
import { describe, expect, it } from "vite-plus/test";

import { PowerShellClixmlDecoder, unescapeClixml } from "./powershellClixml.ts";

const NS = 'xmlns="http://schemas.microsoft.com/powershell/2004/04"';
const SAMPLE =
  `#< CLIXML\r\n<Objs Version="1.1.0.1" ${NS}>` +
  `<S S="Error">Get-Item : 找不到路径“C:\\nope”，因为该路径不存在。_x000D__x000A_</S>` +
  `<S S="Error">所在位置 行:1 字符: 1_x000D__x000A_</S>` +
  `<S S="Error">+ Get-Item C:\\nope_x000D__x000A_</S></Objs>`;
const TEXT =
  "Get-Item : 找不到路径“C:\\nope”，因为该路径不存在。\r\n" +
  "所在位置 行:1 字符: 1\r\n" +
  "+ Get-Item C:\\nope\r\n";

const decodeAll = (chunks: ReadonlyArray<string>) => {
  const decoder = new PowerShellClixmlDecoder();
  return chunks.map((chunk) => decoder.push(chunk)).join("") + decoder.end();
};

describe("PowerShell CLIXML on stderr", () => {
  it("turns errors back into the text a console shows, Chinese included", () => {
    expect(decodeAll([SAMPLE])).toBe(TEXT);
  });

  it("decodes the same whatever chunks the stream arrives in", () => {
    for (const size of [1, 2, 3, 7, 64]) {
      const chunks: Array<string> = [];
      for (let at = 0; at < SAMPLE.length; at += size) chunks.push(SAMPLE.slice(at, at + size));
      expect(decodeAll(chunks)).toBe(TEXT);
    }
  });

  it("emits each record as soon as it is complete", () => {
    const decoder = new PowerShellClixmlDecoder();
    expect(
      decoder.push(
        `#< CLIXML\r\n<Objs Version="1.1.0.1" ${NS}><S S="Error">a_x000D__x000A_</S><S S="Er`,
      ),
    ).toBe("a\r\n");
    expect(decoder.push('ror">b_x000D__x000A_</S></Objs>')).toBe("b\r\n");
  });

  it("keeps plain stderr around and between records as it came", () => {
    expect(
      decodeAll([
        "__marker__native err\r\n",
        `#< CLIXML\r\n<Objs Version="1.1.0.1" ${NS}><S S="Error">x_x000D__x000A_</S>`,
        "boom <not xml> # 50%\r\n",
        "</Objs>",
        "after <b>\r\n",
      ]),
    ).toBe("__marker__native err\r\nx\r\nboom <not xml> # 50%\r\nafter <b>\r\n");
  });

  it("drops progress, prefixes warnings, verbose and debug as a console does", () => {
    const progress =
      '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T>' +
      '<T>System.Object</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV>' +
      "<AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj>";
    expect(
      decodeAll([
        `#< CLIXML\n<Objs Version="1.1.0.1" ${NS}>${progress}<S S="warning">w</S>` +
          '<S S="verbose">v</S><S S="debug">d_x000A_</S><S S="Error" /></Objs>',
      ]),
    ).toBe("WARNING: w\r\nVERBOSE: v\r\nDEBUG: d\n");
  });

  it("holds back only what could still start a CLIXML block", () => {
    const decoder = new PowerShellClixmlDecoder();
    expect(decoder.push("50% <")).toBe("50% ");
    expect(decoder.push("3\r\n#")).toBe("<3\r\n");
    expect(decoder.end()).toBe("#");
  });

  it("unescapes XML entities and the serializer's _xHHHH_ escapes", () => {
    expect(unescapeClixml("a &lt;b&gt; &amp; &quot;c&quot; &#x41;&#66;")).toBe('a <b> & "c" AB');
    expect(unescapeClixml("tab_x0009_end _x005F_x000D_ 🙂_xD83D__xDE00_")).toBe(
      "tab\tend _x000D_ 🙂😀",
    );
  });
});
