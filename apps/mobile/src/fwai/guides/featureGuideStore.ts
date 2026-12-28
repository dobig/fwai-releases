// fwai: the guides this phone has shown, in a file of its own. The file is replaced whole, so an
// app killed at any moment leaves either the old marks or the new ones.
import type { FeatureGuideStore } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import { readFeatureGuideMarks } from "@t3tools/client-runtime/fwai/guides/featureGuideMarks";

import { writeFileAtomically } from "../../lib/atomic-file";

const FILE = "fwai-feature-guides.json";

/** The file's text, or null without one; `replace` leaves the old text or the new, never less. */
export interface FeatureGuideFile {
  readonly read: () => Promise<string | null>;
  readonly replace: (text: string) => Promise<void>;
}

const open = async () => {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, FILE);
};
const phoneFile: FeatureGuideFile = {
  read: async () => {
    const file = await open();
    return file.exists ? await file.text() : null;
  },
  replace: async (text) => writeFileAtomically(await open(), text),
};

export function createFeatureGuideFileStore(file: FeatureGuideFile): FeatureGuideStore {
  let last: Promise<unknown> = Promise.resolve();
  const read = async () => {
    const marks = readFeatureGuideMarks(JSON.parse((await file.read()) ?? "null"));
    if (marks === null) throw new Error("This version cannot read the stored feature guide marks.");
    return marks;
  };
  return {
    read,
    update: (change) => {
      const step = last.then(async () => {
        const next = change(await read());
        if (next !== null) await file.replace(JSON.stringify(next));
        return next !== null;
      });
      last = step.catch(() => undefined);
      return step;
    },
  };
}

export const featureGuideStore = createFeatureGuideFileStore(phoneFile);
