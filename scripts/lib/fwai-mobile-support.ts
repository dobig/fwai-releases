import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type OtaRecord, type OtaRelease, publishDecision } from "./fwai-ota-release.ts";

// Which installed production builds a prod mobile update goes to (scripts/lib/fwai-mobile-support.json,
// docs/fwai/release.md "Supported builds"). An installed app takes only updates for its own runtime
// (expo-updates fingerprint), so `publish --stage prod` publishes to the runtime of every released
// build at or above the line's minVersion, and asks builds below it to update the app.

export const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/));
const Runtime = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z.-]{1,64}$/));

export const SupportBuild = Schema.Struct({
  version: Version,
  runtime: Runtime,
  /** The build's tag, ios/<build> etc., of this repository or dobig/fwai-releases. */
  tag: Schema.String,
});
export type SupportBuild = typeof SupportBuild.Type;

const SupportLine = Schema.Struct({
  /** The oldest native version that gets new updates; only the maintainer moves it. */
  minVersion: Version,
  /** Where a build below minVersion is sent to install a newer one. */
  updateUrl: Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/)),
  /** Tags of dobig/fwai-releases read as further builds: <tagPrefix>/<build>. */
  tagPrefix: Schema.Literals(["ios", "ios-cn", "android"]),
  /** Builds released before their tags moved to dobig/fwai-releases, or tagged only here. */
  builds: Schema.Array(SupportBuild),
});
export type SupportLine = typeof SupportLine.Type;

export const LINE_KEYS = ["main/ios", "cn/ios", "main/android"] as const;
export type LineKey = (typeof LINE_KEYS)[number];

const MinVersions = Schema.Struct({
  "main/ios": Version,
  "cn/ios": Version,
  "main/android": Version,
});

export const MobileSupport = Schema.Struct({
  lines: Schema.Struct({
    "main/ios": SupportLine,
    "cn/ios": SupportLine,
    "main/android": SupportLine,
  }),
  /**
   * The native inputs (fwai-mobile-native-inputs.ts) someone confirmed the current JavaScript runs
   * on at these minVersions. Changing native code without updating it fails check:changed and prod
   * publishes.
   */
  nativeInputs: Schema.Struct({ sha256: Schema.String, minVersions: MinVersions }),
});
export type MobileSupport = typeof MobileSupport.Type;

export const decodeMobileSupport = Schema.decodeUnknownOption(Schema.fromJsonString(MobileSupport));

export const encodeMobileSupport = (support: MobileSupport) =>
  `${JSON.stringify(support, null, 2)}\n`;

export const lineKeyOf = (app: string, platform: string): LineKey | undefined =>
  LINE_KEYS.find((key) => key === `${app}/${platform}`);

export const compareVersions = (a: string, b: string) => {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/** What a tag of dobig/fwai-releases says about its build, or why it cannot be read. */
export const tagBuild = (
  tag: string,
  message: string | undefined,
  desktopPackageJson: string | undefined,
): SupportBuild | string => {
  const runtime = /^runtime ([0-9A-Za-z.-]{1,64})$/m.exec(message?.split("\n")[0] ?? "")?.[1];
  if (!runtime) return `${tag} records no runtime`;
  let version: unknown;
  try {
    version = JSON.parse(desktopPackageJson ?? "null")?.version;
  } catch {
    version = undefined;
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    return `${tag}: no release version in apps/desktop/package.json of its commit`;
  }
  return { version, runtime, tag };
};

export interface SupportedRuntime {
  readonly runtime: string;
  /** The newest version built with it: two builds with one runtime run the same native code. */
  readonly version: string;
}

export interface SupportPlan {
  readonly supported: ReadonlyArray<SupportedRuntime>;
  readonly dropped: ReadonlyArray<SupportedRuntime>;
}

/** Each runtime of a line's builds, supported when one of its builds is at or above minVersion. */
export const supportPlan = (
  minVersion: string,
  builds: ReadonlyArray<SupportBuild>,
): SupportPlan | string => {
  const newest = new Map<string, string>();
  for (const build of builds) {
    const known = newest.get(build.runtime);
    if (known === undefined || compareVersions(build.version, known) > 0) {
      newest.set(build.runtime, build.version);
    }
  }
  const runtimes = [...newest]
    .map(([runtime, version]) => ({ runtime, version }))
    .toSorted(
      (a, b) => compareVersions(b.version, a.version) || a.runtime.localeCompare(b.runtime),
    );
  const supported = runtimes.filter((each) => compareVersions(each.version, minVersion) >= 0);
  if (supported.length === 0) {
    return `no released build is at or above minVersion ${minVersion}; release one before raising it`;
  }
  return {
    supported,
    dropped: runtimes.filter((each) => compareVersions(each.version, minVersion) < 0),
  };
};

/** In a manifest's extra.fwai, and in the release record: install minVersion or later from url. */
export const UpdateApp = Schema.Struct({ minVersion: Version, url: Schema.String });
export type UpdateApp = typeof UpdateApp.Type;

export const updateAppOf = (line: SupportLine): UpdateApp => ({
  minVersion: line.minVersion,
  url: line.updateUrl,
});

const sameUpdateApp = (a: UpdateApp | undefined, b: UpdateApp | undefined) =>
  a?.minVersion === b?.minVersion && a?.url === b?.url;

/** The mobile record's fields beyond the shared one (fwai-mobile-update.ts ReleaseRecord). */
export interface SupportRecord extends OtaRecord {
  readonly updatePrompt?: boolean | undefined;
  readonly updateApp?: UpdateApp | undefined;
}

/** publishDecision, where live content that asks for an app update differs from the same without. */
export const groupDecision = (
  history: ReadonlyArray<OtaRelease<SupportRecord>>,
  contentId: string,
  updateApp: UpdateApp | undefined,
) => {
  const decision = publishDecision(history, contentId);
  return decision === "live" && !sameUpdateApp(history[0]?.record.updateApp, updateApp)
    ? "publish"
    : decision;
};

/**
 * Why a runtime below minVersion cannot be asked to update: its live update has to run
 * JavaScript that shows the prompt (published by this tool since it has one), so the prompt
 * reaches those apps first with an ordinary update.
 */
export const updatePromptProblem = (live: OtaRelease<SupportRecord> | undefined) => {
  if (!live) return "it never had an update, so it runs the JavaScript built into it";
  if (live.record.type !== "manifest") return `${live.tag} sends it back to its built-in update`;
  return live.record.updatePrompt === true
    ? undefined
    : `its live update ${live.tag} has no update prompt`;
};

/** A manifest with extra.fwai.updateApp set to `updateApp`, or removed when it is undefined. */
export const withUpdateApp = (json: string, updateApp: UpdateApp | undefined) => {
  try {
    const manifest: unknown = JSON.parse(json);
    if (typeof manifest !== "object" || manifest === null || !("launchAsset" in manifest)) {
      return undefined;
    }
    const extra = "extra" in manifest && typeof manifest.extra === "object" ? manifest.extra : {};
    const { fwai, ...rest } = { ...extra } as { fwai?: Record<string, unknown> };
    const { updateApp: _old, ...keep } = fwai ?? {};
    const nextFwai = updateApp === undefined ? keep : { ...keep, updateApp };
    return JSON.stringify({
      ...manifest,
      extra: { ...rest, ...(Object.keys(nextFwai).length === 0 ? {} : { fwai: nextFwai }) },
    });
  } catch {
    return undefined;
  }
};

const decodeUpdateApp = Schema.decodeUnknownOption(UpdateApp);

/** The update-app request a manifest carries, as the app reads it. */
export const manifestUpdateApp = (json: string): UpdateApp | undefined => {
  try {
    const manifest: unknown = JSON.parse(json);
    const fwai =
      typeof manifest === "object" && manifest !== null && "extra" in manifest
        ? (manifest.extra as { fwai?: { updateApp?: unknown } } | null)?.fwai
        : undefined;
    return Option.getOrUndefined(decodeUpdateApp(fwai?.updateApp));
  } catch {
    return undefined;
  }
};
