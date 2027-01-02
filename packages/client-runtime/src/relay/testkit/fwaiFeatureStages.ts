import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";

/** The stage table with `clientSync` on dev only, as before it opened: closed on staging and prod. */
export const CLIENT_SYNC_DEV_ONLY = { ...FWAI_FEATURE_STAGES, clientSync: "dev" } as const;
