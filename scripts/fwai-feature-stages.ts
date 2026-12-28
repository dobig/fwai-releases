// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A small CLI that fwai-promote-changes.sh runs; no Effect runtime.
// What a promote changes in the phased feature table (packages/shared/src/fwaiFeatureStages.ts):
// it loads the table from both commits and compares where each feature is open on the target.
//
//   node scripts/fwai-feature-stages.ts staging|prod <base rev> <rev>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

type Stage = "dev" | "staging" | "prod";
type Table = Readonly<Record<string, Stage>>;

export const FEATURE_TABLE_PATH = "packages/shared/src/fwaiFeatureStages.ts";
const REACH: Readonly<Record<Stage, number>> = { dev: 0, staging: 1, prod: 2 };
const opensOn = (stage: Stage | undefined, target: Stage) =>
  stage !== undefined && REACH[target] <= REACH[stage];

export interface FeatureStageChanges {
  /** Open on the target now and not before; `was` is undefined for a feature new to the table. */
  readonly opened: ReadonlyArray<{ feature: string; stage: Stage; was: Stage | undefined }>;
  /** Removed from the table, so no longer behind a switch, and closed on the target before. */
  readonly unswitched: ReadonlyArray<{ feature: string; was: Stage }>;
  readonly stillClosed: ReadonlyArray<{ feature: string; stage: Stage }>;
  /** Every feature open on the target now, newly or not. */
  readonly open: ReadonlyArray<{ feature: string; stage: Stage }>;
  /** Open on the target before and closed now. */
  readonly closed: ReadonlyArray<{ feature: string; stage: Stage; was: Stage }>;
}

/** `before` is undefined when the target's commit has no table yet. */
export function featureStageChanges(
  before: Table | undefined,
  after: Table,
  target: Stage,
): FeatureStageChanges {
  const changes = { opened: [], unswitched: [], stillClosed: [], open: [], closed: [] } as {
    -readonly [K in keyof FeatureStageChanges]: Array<FeatureStageChanges[K][number]>;
  };
  for (const [feature, stage] of Object.entries(after)) {
    const was = before?.[feature];
    if (opensOn(stage, target)) {
      changes.open.push({ feature, stage });
      if (before !== undefined && !opensOn(was, target))
        changes.opened.push({ feature, stage, was });
    } else if (was !== undefined && opensOn(was, target)) {
      changes.closed.push({ feature, stage, was });
    } else {
      changes.stillClosed.push({ feature, stage });
    }
  }
  for (const [feature, was] of Object.entries(before ?? {})) {
    if (!(feature in after) && !opensOn(was, target)) changes.unswitched.push({ feature, was });
  }
  return changes;
}

/** The table as `rev` has it; undefined when that commit has no table. */
export async function loadFeatureTable(
  rev: string,
  cwd = process.cwd(),
): Promise<Table | undefined> {
  const shown = NodeChildProcess.spawnSync("git", ["show", `${rev}:${FEATURE_TABLE_PATH}`], {
    cwd,
    encoding: "utf8",
  });
  if (shown.status !== 0) return undefined;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-feature-stages-"));
  try {
    const file = NodePath.join(dir, "fwaiFeatureStages.mts");
    NodeFS.writeFileSync(file, shown.stdout);
    const module = (await import(NodeURL.pathToFileURL(file).href)) as {
      FWAI_FEATURE_STAGES: Table;
    };
    return module.FWAI_FEATURE_STAGES;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

export function describeFeatureStageChanges(
  changes: FeatureStageChanges,
  target: Stage,
  baseHasTable: boolean,
): string {
  const lines: Array<string> = [];
  const section = (title: string, items: ReadonlyArray<string>) => {
    lines.push(
      `${title}:`,
      ...(items.length === 0 ? ["- none"] : items.map((item) => `- ${item}`)),
    );
  };
  if (!baseHasTable) {
    section(
      `open on ${target} (origin/${target} has no feature table to compare with)`,
      changes.open.map(({ feature, stage }) => `${feature} (${stage})`),
    );
  }
  section(`newly open on ${target}`, [
    ...changes.opened.map(({ feature, stage, was }) =>
      was === undefined ? `${feature} (${stage}, new)` : `${feature} (${stage}, was ${was})`,
    ),
    ...changes.unswitched.map(({ feature, was }) => `${feature} (switch removed, was ${was})`),
  ]);
  section(
    `still closed on ${target}`,
    changes.stillClosed.map(({ feature, stage }) => `${feature} (${stage})`),
  );
  if (changes.closed.length > 0) {
    section(
      `closed again on ${target}`,
      changes.closed.map(({ feature, stage, was }) => `${feature} (${stage}, was ${was})`),
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const [target, base, rev] = process.argv.slice(2);
  if ((target !== "staging" && target !== "prod") || !base || !rev) {
    console.error("usage: node scripts/fwai-feature-stages.ts staging|prod <base rev> <rev>");
    process.exit(2);
  }
  const after = await loadFeatureTable(rev);
  if (after === undefined) {
    console.log(`${rev} has no ${FEATURE_TABLE_PATH}`);
  } else {
    const before = await loadFeatureTable(base);
    console.log(
      describeFeatureStageChanges(
        featureStageChanges(before, after, target),
        target,
        before !== undefined,
      ),
    );
  }
}
