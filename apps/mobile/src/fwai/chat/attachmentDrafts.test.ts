import { describe, expect, it } from "vite-plus/test";

import {
  changeDrafts,
  draftKindOf,
  draftsIn,
  emptyDrafts,
  type PickedFile,
  pickChatMedia,
  serialQueue,
  temporaryFiles,
  updateDraft,
} from "./attachmentDrafts";

interface Draft {
  readonly key: string;
  readonly status: "uploading" | "ready";
}

describe("composer attachment drafts (R148)", () => {
  it("never carries a draft into another conversation, even when its upload ends later", () => {
    let state = emptyDrafts<Draft>("c1");
    state = changeDrafts(state, "c1", (all) => [
      ...all,
      { key: "d1", status: "uploading" as const },
    ]);
    expect(draftsIn(state, "c1")).toHaveLength(1);
    // The screen now shows c2: c1's file is not offered there, and adding one starts afresh.
    expect(draftsIn(state, "c2")).toEqual([]);
    const moved = changeDrafts(state, "c2", (all) => [
      ...all,
      { key: "d2", status: "uploading" as const },
    ]);
    expect(draftsIn(moved, "c2").map((draft) => draft.key)).toEqual(["d2"]);
    // c1's upload finishing after the switch changes nothing in c2.
    expect(updateDraft(moved, "c1", "d1", { status: "ready" })).toBe(moved);
    expect(updateDraft(state, "c1", "d1", { status: "ready" }).drafts).toEqual([
      { key: "d1", status: "ready" },
    ]);
  });
});

describe("draft kinds", () => {
  it("tells images, videos and other files apart by name", () => {
    expect(draftKindOf("a.PNG")).toBe("image");
    expect(draftKindOf("clip.mov")).toBe("video");
    expect(draftKindOf("clip.MP4")).toBe("video");
    expect(draftKindOf("clip.m4v")).toBe("video");
    expect(draftKindOf("clip.webm")).toBe("file");
    expect(draftKindOf("notes.pdf")).toBe("file");
  });
});

describe("serialQueue", () => {
  it("starts each task only once the one before settled, failures included", async () => {
    const run = serialQueue();
    const events: string[] = [];
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const secondStarted = Promise.withResolvers<void>();
    const first = run(async () => {
      events.push("start 1");
      await gates[0]!.promise;
      events.push("end 1");
      throw new Error("upload failed");
    });
    const second = run(async () => {
      events.push("start 2");
      secondStarted.resolve();
      await gates[1]!.promise;
      events.push("end 2");
      return 2;
    });
    const third = run(async () => {
      events.push("start 3");
      return 3;
    });
    await Promise.resolve();
    expect(events).toEqual(["start 1"]);
    gates[0]!.resolve();
    await expect(first).rejects.toThrow("upload failed");
    await secondStarted.promise;
    expect(events).not.toContain("start 3");
    gates[1]!.resolve();
    expect(await second).toBe(2);
    expect(await third).toBe(3);
    expect(events).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3"]);
  });
});

describe("pickChatMedia", () => {
  const library = () => {
    const picked: ReadonlyArray<PickedFile> = [
      { uri: "file:///picker/IMG_1.JPG", name: "IMG_1.JPG", sizeBytes: 10, kind: "image" },
    ];
    const calls: Array<"library"> = [];
    return { calls, pick: () => (calls.push("library"), Promise.resolve(picked)), picked };
  };

  it("takes Take Photo from the composer's camera, never the library, as a temporary file", async () => {
    const photos = library();
    let shots = 0;
    const takePhoto = () => {
      shots += 1;
      return Promise.resolve({
        canceled: false as const,
        assets: [
          {
            uri: "file:///cache/Camera/A1B2.jpg",
            width: 3,
            height: 4,
            type: "image" as const,
            mimeType: "image/jpeg",
            fileName: "photo.jpg",
          },
        ],
      });
    };
    expect(await pickChatMedia({ captureMedia: takePhoto }, photos.pick)).toEqual({
      files: [
        { uri: "file:///cache/Camera/A1B2.jpg", name: "photo.jpg", sizeBytes: null, kind: "image" },
      ],
      temporary: true,
    });
    expect(shots).toBe(1);
    expect(photos.calls).toEqual([]);
  });

  it("picks nothing when the camera is closed or cancelled", async () => {
    const photos = library();
    const closed = await pickChatMedia({ captureMedia: () => Promise.resolve(null) }, photos.pick);
    const cancelled = await pickChatMedia(
      { captureMedia: () => Promise.resolve({ canceled: true as const, assets: null }) },
      photos.pick,
    );
    expect(closed.files).toEqual([]);
    expect(cancelled.files).toEqual([]);
    expect(photos.calls).toEqual([]);
  });

  it("keeps Photo Library on the library picker, its files not temporary", async () => {
    const photos = library();
    expect(await pickChatMedia("library", photos.pick)).toEqual({
      files: photos.picked,
      temporary: false,
    });
    expect(photos.calls).toEqual(["library"]);
  });
});

describe("temporaryFiles", () => {
  const tracked = () => {
    const deleted: Array<string> = [];
    return { deleted, files: temporaryFiles((uri) => void deleted.push(uri)) };
  };

  it("deletes a photo refused on pick at once", () => {
    const { deleted, files } = tracked();
    files.discard("file:///Camera/refused.jpg");
    expect(deleted).toEqual(["file:///Camera/refused.jpg"]);
  });

  it("keeps a photo while its draft is in the strip, uploaded or not", () => {
    const { deleted, files } = tracked();
    files.hold("d1", "file:///Camera/kept.jpg");
    files.settled("d1");
    files.hold("d2", "file:///Camera/uploading.jpg");
    expect(deleted).toEqual([]);
  });

  it("deletes a removed draft's photo once its upload settled, not before", () => {
    const { deleted, files } = tracked();
    files.hold("d1", "file:///Camera/removed.jpg");
    files.release("d1");
    expect(deleted).toEqual([]);
    files.settled("d1");
    expect(deleted).toEqual(["file:///Camera/removed.jpg"]);
    files.release("d1");
    files.settled("d1");
    expect(deleted).toEqual(["file:///Camera/removed.jpg"]);
  });

  it("deletes sent drafts' photos, and every photo when the composer closes", () => {
    const { deleted, files } = tracked();
    files.hold("sent", "file:///Camera/sent.jpg");
    files.settled("sent");
    files.release("sent");
    expect(deleted).toEqual(["file:///Camera/sent.jpg"]);
    files.hold("left", "file:///Camera/left.jpg");
    files.settled("left");
    files.hold("failing", "file:///Camera/failing.jpg");
    files.releaseAll();
    expect(deleted).toEqual(["file:///Camera/sent.jpg", "file:///Camera/left.jpg"]);
    files.settled("failing");
    expect(deleted).toEqual([
      "file:///Camera/sent.jpg",
      "file:///Camera/left.jpg",
      "file:///Camera/failing.jpg",
    ]);
  });
});
