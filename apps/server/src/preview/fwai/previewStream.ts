import { FwaiPreviewStreamResumeId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isResumeId = Schema.is(FwaiPreviewStreamResumeId);

/**
 * A viewer's resume key is bound to its session, so another session cannot claim its
 * control, and only viewers that may operate get one.
 */
export const resumeInput = (
  session: { readonly sessionId: string },
  params: URLSearchParams,
  canOperate: boolean,
): { readonly resumeKey?: string } => {
  const resumeId = params.get("resumeId");
  return canOperate && isResumeId(resumeId)
    ? { resumeKey: `${session.sessionId}:${resumeId}` }
    : {};
};
