// fwai: the owner's clients' privacy and consent switches.
import {
  FwaiPrivacyConsentInput,
  FwaiPrivacyConsentResult,
  FwaiClientActionError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";

import * as FwaiPrivacyConsent from "../../../fwai/privacyConsent/FwaiPrivacyConsent.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PrivacyConsentTool = Tool.make("fwai_privacy_consent", {
  description:
    "Read or change the privacy and consent switches of the user's fwai apps: voice transcription, transcript cleanup and raw audio on web and desktop; dictation, raw audio, crash reports, connection traces and Live Activities on mobile. By default (`target: current`) it reads or sets them in the app the user sent this message from, now; Live Activities need that app to be the phone, and are never pushed with `target: all`. `target: all`: `read` what this environment pushes and what each connected app reports, `set` pushes `values` to every app of the user, each taking it once when it next connects. Only when the user asks. System permissions (notifications, microphone, accessibility) need the OS prompt and cannot be set here.",
  parameters: FwaiPrivacyConsentInput,
  success: FwaiPrivacyConsentResult,
  failure: Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    FwaiPrivacyConsent.FwaiPrivacyConsent,
    FwaiClientActions.FwaiClientActions,
  ],
})
  .annotate(Tool.Title, "Privacy and consent switches")
  .annotate(Tool.Destructive, true);

export const PrivacyConsentToolkit = Toolkit.make(PrivacyConsentTool);
