import { createFeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import { describe, expect, it } from "vite-plus/test";

import { createFeatureGuideFileStore } from "./featureGuideStore";

/** The phone's file, which outlives the app. */
function makeFile(text: string | null = null) {
  const file = {
    text,
    read: async () => file.text,
    replace: async (next: string) => void (file.text = next),
  };
  return file;
}

type RelayMode = "up" | "down" | "old" | "empty";
const relayIn = (mode: RelayMode, seen: Array<FeatureGuideSeen>) => ({
  list: async () =>
    mode === "down"
      ? ("unreachable" as const)
      : mode === "old"
        ? ("unsupported" as const)
        : mode === "empty"
          ? []
          : seen,
  mark: async (_account: string, mark: FeatureGuideSeen) => {
    if (mode === "down" || mode === "old") return false;
    seen.push(mark);
    return true;
  },
});

/** Starts the app and puts on screen what it wants to show; the guide's id, or null. */
async function startApp(file: ReturnType<typeof makeFile>, relay = relayIn("up", [])) {
  const guides = createFeatureGuideController({
    guides: FEATURE_GUIDES,
    end: "phone",
    store: createFeatureGuideFileStore(file),
    relay,
    prepare: async () => {},
  });
  const show = async (agentOn: boolean) => {
    const context = { agentOn, agentInvitable: false, agentJobs: "off" as const };
    guides.setConditions({ account: { id: "alice" }, context, clear: true });
    await guides.check();
    await guides.onScreen();
    return guides.getSnapshot()?.guide.id ?? null;
  };
  return { guides, show };
}

describe("shows only the first time (phone)", () => {
  it.each(["up", "down", "old", "empty"] as const)(
    "not again after the app was killed with nothing pressed, the relay %s",
    async (mode) => {
      const file = makeFile();
      const seen: Array<FeatureGuideSeen> = [];
      expect(await (await startApp(file, relayIn("up", seen))).show(true)).toBe("fwai-bot");
      expect(await (await startApp(file, relayIn(mode, seen))).show(true)).toBeNull();
    },
  );

  it("not again after fwai Bot was turned off and on", async () => {
    const file = makeFile();
    const app = await startApp(file);
    expect(await app.show(true)).toBe("fwai-bot");
    app.guides.close();
    expect(await app.show(false)).toBeNull();
    expect(await app.show(true)).toBeNull();
    expect(await (await startApp(file)).show(true)).toBeNull();
  });

  it("nothing while its file cannot be read, which it leaves as it is", async () => {
    const file = makeFile("{ from a later version");
    expect(await (await startApp(file)).show(true)).toBeNull();
    expect(file.text).toBe("{ from a later version");
  });
});
