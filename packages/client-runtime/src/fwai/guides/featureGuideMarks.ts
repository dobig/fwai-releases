// fwai: what this device remembers of the guides it showed. One mark here is enough to never show
// that guide here again to that account, whatever the relay answers.
import type { FeatureGuideEnd, FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import * as Schema from "effect/Schema";

import type { FeatureGuide } from "./featureGuides.ts";

const GuideIds = Schema.Array(Schema.String);

export const FeatureGuideMarks = Schema.Struct({
  /** Seen with nobody signed in: counts for whoever uses this device. */
  signedOut: GuideIds,
  /** By account id. `unsent` ones the relay has not taken yet. */
  accounts: Schema.Record(Schema.String, Schema.Struct({ seen: GuideIds, unsent: GuideIds })),
});
export type FeatureGuideMarks = typeof FeatureGuideMarks.Type;

const isFeatureGuideMarks = Schema.is(FeatureGuideMarks);

export const NO_FEATURE_GUIDE_MARKS: FeatureGuideMarks = { signedOut: [], accounts: {} };

/** Null for what this version cannot read, which must not pass for "nothing seen". */
export const readFeatureGuideMarks = (stored: unknown): FeatureGuideMarks | null =>
  stored === undefined || stored === null
    ? NO_FEATURE_GUIDE_MARKS
    : isFeatureGuideMarks(stored)
      ? stored
      : null;

const accountMarks = (marks: FeatureGuideMarks, account: string) =>
  Object.hasOwn(marks.accounts, account) ? marks.accounts[account]! : { seen: [], unsent: [] };

export const isSeenHere = (marks: FeatureGuideMarks, account: string | null, id: string) =>
  marks.signedOut.includes(id) ||
  (account !== null && accountMarks(marks, account).seen.includes(id));

/** Marks a guide for the account using this device; null when it has one of its marks already. */
export function withSeenHere(
  marks: FeatureGuideMarks,
  account: string | null,
  ids: ReadonlyArray<string>,
): FeatureGuideMarks | null {
  if (ids.some((id) => isSeenHere(marks, account, id))) return null;
  if (account === null) return { ...marks, signedOut: [...marks.signedOut, ...ids] };
  const { seen, unsent } = accountMarks(marks, account);
  return {
    ...marks,
    accounts: {
      ...marks.accounts,
      [account]: { seen: [...seen, ...ids], unsent: [...unsent, ...ids] },
    },
  };
}

export const unsentMarks = (marks: FeatureGuideMarks, account: string) =>
  accountMarks(marks, account).unsent;

export function withoutUnsent(
  marks: FeatureGuideMarks,
  account: string,
  id: string,
): FeatureGuideMarks {
  const { seen, unsent } = accountMarks(marks, account);
  return {
    ...marks,
    accounts: {
      ...marks.accounts,
      [account]: { seen, unsent: unsent.filter((other) => other !== id) },
    },
  };
}

/** What seeing a guide leaves in memory. */
export const guideMarks = ({ id, marks }: Pick<FeatureGuide, "id" | "marks">) => marks ?? [id];

export const isShownOn = ({ audience }: Pick<FeatureGuide, "audience">, end: FeatureGuideEnd) =>
  audience === "either" || audience === "each" || audience === end;

/** Whether the account's marks from all its devices end the guide on this kind of device. */
export const isSeenByAccount = (
  { id, audience }: Pick<FeatureGuide, "id" | "audience">,
  end: FeatureGuideEnd,
  seen: ReadonlyArray<FeatureGuideSeen>,
) => seen.some((mark) => mark.guideId === id && (audience === "either" || mark.end === end));
