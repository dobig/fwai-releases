import * as Schema from "effect/Schema";

/**
 * `resumeId` URL parameter of the preview stream: one viewer's id across its reconnects.
 * Within the same session it takes back the control its previous connection held.
 */
export const FwaiPreviewStreamResumeId = Schema.String.check(Schema.isPattern(/^[\w-]{8,128}$/));
