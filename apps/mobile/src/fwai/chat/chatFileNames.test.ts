import { describe, expect, it } from "vite-plus/test";

import { fileName, videoName } from "./chatFileNames";

describe("fileName", () => {
  it("keeps short names and their extension, and bounds long CJK names to 200 bytes", () => {
    expect(fileName("report.pdf")).toBe("report.pdf");
    const long = `${"计划".repeat(60)}.pdf`;
    const bounded = fileName(long);
    expect(new TextEncoder().encode(bounded).length).toBeLessThanOrEqual(200);
    expect(bounded.endsWith(".pdf")).toBe(true);
    expect(bounded.startsWith("计划")).toBe(true);
  });

  it("drops separators and control characters", () => {
    expect(fileName("a/b\\c\u0001.txt")).toBe("a_b_c_.txt");
    expect(fileName("  ")).toBe("file");
  });
});

describe("videoName", () => {
  it("keeps a video's picked name", () => {
    expect(videoName("IMG_0001.MOV", "file:///tmp/export.mp4")).toBe("IMG_0001.MOV");
    expect(videoName("clip.m4v", "file:///tmp/a.m4v")).toBe("clip.m4v");
  });

  it("takes the exported file's extension when the picked name has none of a video", () => {
    expect(videoName("IMG_0001", "file:///tmp/ImagePicker/ABC.mp4")).toBe("IMG_0001.mp4");
    expect(videoName("IMG_0001.HEVC", "file:///tmp/ABC.MOV?x=1")).toBe("IMG_0001.mov");
    expect(videoName(null, "file:///tmp/ImagePicker/ABC.mp4")).toBe("ABC.mp4");
  });

  it("never renames a video to .jpg, and leaves a name it cannot place for the relay to refuse", () => {
    expect(videoName("screen.webm", "file:///tmp/screen.webm")).toBe("screen.webm");
    expect(videoName(undefined, "content://media/external/video/12")).toBe("12");
  });
});
