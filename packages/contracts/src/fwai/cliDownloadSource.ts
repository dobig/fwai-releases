import { Schema } from "effect";

/** Where the server downloads Claude Code and Codex, once it has measured or been told. */
export const FwaiCliDownloadSourceConfig = Schema.Struct({
  source: Schema.Literals(["official", "mirror"]),
  mirrorBase: Schema.String,
});
export type FwaiCliDownloadSourceConfig = typeof FwaiCliDownloadSourceConfig.Type;

/** Spread into upstream's `ServerConfig`. Absent until the server knows its source. */
export const FwaiServerConfigFields = {
  fwaiCliDownloadSource: Schema.optionalKey(FwaiCliDownloadSourceConfig),
} as const;
