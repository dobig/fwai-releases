// fwai: the site a `request_secret` value is bound to for typing into pages. The server reads it
// from the thread's newest browser tab when the agent asks, never from the agent's own words
// (label, reason, url), and records it on the card, where the user may change or clear it.
import {
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type OrchestratorMcpRequestSecretInput,
  type ThreadId,
  type VaultEntrySummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PreviewManager from "../../preview/Manager.ts";
import * as Domains from "../../vault/domains.ts";
import type { McpInvocationScope } from "../McpInvocationContext.ts";
import { GroupOwnerApproved, isGroupChatCaller, mayUseVault } from "./callerRun.ts";

/**
 * The host of the thread's most recently updated http(s) tab, if any. A newest page whose host
 * cannot be bound binds nothing, rather than an older tab's host.
 */
const threadPageSite = Effect.fn("FwaiSecretSite.threadPageSite")(function* (
  previews: PreviewManager.PreviewManager["Service"],
  threadId: ThreadId,
) {
  const { sessions } = yield* previews.list({ threadId });
  const page = sessions
    .toReversed()
    .flatMap((session) => (session.navStatus._tag === "Idle" ? [] : [session.navStatus.url]))
    .find(Domains.isWebPage);
  return page === undefined ? undefined : (Domains.pageSite(page) ?? undefined);
});

/**
 * Reads a thread's page site. The MCP server is built beside the preview manager, as `/mcp`'s
 * own preview tools need it; where none runs (tests of other tools) there is no page.
 */
export const pageSiteReader = Effect.gen(function* () {
  const previews = yield* Effect.serviceOption(PreviewManager.PreviewManager);
  return (threadId: ThreadId) =>
    Option.match(previews, {
      onNone: () => Effect.undefined,
      onSome: (manager) => threadPageSite(manager, threadId),
    });
});

/** The card's `site`: only a single value handed over as a `secretRef` is typed into pages. */
export const cardSite = (
  input: Pick<OrchestratorMcpRequestSecretInput, "fields">,
  delivery: "secretRef" | "file" | undefined,
  page: string | undefined,
) =>
  delivery === "file" || input.fields !== undefined || page === undefined ? {} : { site: page };

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

type NamedEntry =
  | { readonly type: "ok"; readonly entry: Pick<VaultEntrySummary, "name" | "domains"> }
  | { readonly type: "not_found" };

/**
 * Whether a named entry needs the user to confirm the site first: `forPage` and no domains. The
 * page must be open, and a group chat's run, which shows no card, cannot ask.
 */
const confirmSiteFor = Effect.fnUntraced(function* (
  input: Pick<OrchestratorMcpRequestSecretInput, "forPage" | "delivery">,
  lookup: NamedEntry,
  run: Pick<OrchestrationV2Run, "actingAccountId">,
  scope: Pick<McpInvocationScope, "fwaiRun">,
  page: string | undefined,
) {
  if (lookup.type !== "ok") return false;
  const { entry } = lookup;
  if (input.forPage !== true || input.delivery === "file" || entry.domains.length > 0) return false;
  if (
    isGroupChatCaller(scope) ||
    (run.actingAccountId !== undefined && (yield* GroupOwnerApproved))
  ) {
    return yield* refusal(
      `${entry.name} has no domains, and a run started from a group chat cannot ask the user to confirm a site. Tell the group your owner needs to add the site's domain to this vault entry first.`,
    );
  }
  if (page === undefined) {
    return yield* refusal(
      "Open the login page in the browser first, then call request_secret again with `name` and `forPage: true`.",
    );
  }
  return true;
});

/**
 * How a run uses the entry it named: with no card when the vault is the run's own to use and no
 * site needs confirming; otherwise through a card, which confirms the site when it must.
 */
export const namedEntryUse = Effect.fnUntraced(function* (
  input: Pick<OrchestratorMcpRequestSecretInput, "forPage" | "delivery">,
  lookup: NamedEntry,
  run: Pick<OrchestrationV2Run, "actingAccountId">,
  scope: Pick<McpInvocationScope, "fwaiRun">,
  page: string | undefined,
) {
  const confirmSite = yield* confirmSiteFor(input, lookup, run, scope, page);
  return { confirmSite, withoutCard: !confirmSite && (yield* mayUseVault(run)) };
});
