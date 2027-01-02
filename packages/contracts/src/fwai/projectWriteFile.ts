import * as Schema from "effect/Schema";

/** Fields fwai adds to `ProjectWriteFileInput`. */
export const FwaiProjectWriteFileFields = {
  // `fileContentRevision` of each text this write may replace. A file with any other text than these
  // and `contents`, or a deleted one, stays as it is and the write fails with `changed_on_disk`.
  // Omitted (older clients), it replaces what is there; older servers ignore it.
  ifRevisions: Schema.optional(Schema.Array(Schema.String)),
};
