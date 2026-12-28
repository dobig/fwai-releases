import {
  type PreviewAutomationRequest,
  type PreviewAutomationTypeVaultSecretInput,
  ThreadId,
  VAULT_FILL_FAILURE_MESSAGES,
  type VaultFillFailureReason,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Page } from "playwright-core";

import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Domains from "../../vault/domains.ts";
import * as DesktopBrowserChannel from "../DesktopBrowserChannel.ts";
import * as PreviewManager from "../Manager.ts";
import {
  DEFAULT_TIMEOUT_MS,
  pageAnswer,
  ServerBrowserOperationError,
  targetLocator,
  textTarget,
} from "../ServerBrowserPage.ts";

type TypeTarget = Omit<PreviewAutomationTypeVaultSecretInput, "secretRef" | "projectId" | "tabId">;

/** Checks the target can take text; `insert` then types into it. */
const prepareTyping = async (page: Page, input: TypeTarget) => {
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  // The document holding the field; textTarget refuses a focus inside a frame.
  const frameUrl = (): Promise<string> =>
    locator === null
      ? page.evaluate(() => (globalThis as unknown as { document: { URL: string } }).document.URL)
      : locator.evaluate((element) => element.ownerDocument.URL, undefined, { timeout });
  if (locator !== null && input.clear) {
    return { frameUrl, insert: (text: string) => locator.fill(text, { timeout }) };
  }
  const target =
    locator === null
      ? // A `*:focus` locator needs Playwright's utility world, which some desktop tabs never get.
        await pageAnswer(page.evaluateHandle(textTarget, null), timeout)
      : await locator.evaluateHandle(textTarget, false, { timeout });
  const focused = target.asElement() !== null;
  await target.dispose();
  if (!focused) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "The target is not an enabled text field, so no text was typed.",
    });
  }
  return {
    frameUrl,
    insert: async (text: string) => {
      if (input.clear) {
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.press("Delete");
      }
      await page.keyboard.insertText(text);
    },
  };
};

const fillRefused = (
  reason: VaultFillFailureReason,
  hosts?: { readonly pageHost: string; readonly allowedDomains: ReadonlyArray<string> },
) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationVaultFillError",
    message: VAULT_FILL_FAILURE_MESSAGES[reason],
    detail: hosts === undefined ? reason : { reason, ...hosts },
  });

const hostOf = (url: string) =>
  URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, "") : url;

/**
 * Types a ref's value only if the field's own frame is on its site over https, checked after the
 * value is read and again just before typing so a navigation in between refuses. A refusal leaves
 * the ref for a retry; it is spent once typing starts, whatever comes of it.
 */
export const typeSecret = async (
  page: Page,
  input: TypeTarget,
  secret: {
    readonly open: () => Promise<{ readonly value: string; readonly site: Domains.FillSite }>;
    readonly spend: () => Promise<void>;
  },
) => {
  const { value, site } = await secret.open().catch(() => {
    throw fillRefused("ref_used");
  });
  if (site.type === "unconfirmed") throw fillRefused("site_not_confirmed");
  if (site.type === "none") throw fillRefused("not_for_pages");
  const typing = await prepareTyping(page, input);
  const url = await typing.frameUrl();
  const check = Domains.fillSiteCheck(site, url);
  if (check === "not_https") throw fillRefused("page_not_https");
  if (check === "mismatch") {
    throw fillRefused(
      "domain_mismatch",
      site.type === "domains" ? { pageHost: hostOf(url), allowedDomains: site.domains } : undefined,
    );
  }
  if ((await typing.frameUrl()) !== url) throw fillRefused("domain_mismatch");
  await secret.spend().catch(() => {
    throw fillRefused("ref_used");
  });
  // Spending yields to the event loop; a page that moved meanwhile gets nothing, and the ref is gone.
  if ((await typing.frameUrl()) !== url) throw fillRefused("domain_mismatch");
  // Playwright errors can echo call arguments; report none of this one's.
  await typing.insert(value).catch(() => {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: "The secret could not be typed into this field, and its secretRef is used up.",
    });
  });
};

/** The server browser's `typeVaultSecret` operation. */
export const make = Effect.fn("ServerBrowser.fwaiVaultFill")(function* (server: {
  readonly tabs: ReadonlyMap<string, unknown>;
  readonly keyOf: (threadId: string, tabId: string) => string;
  readonly latestThreadTab: (threadId: string, agentSessionId?: string) => unknown;
}) {
  const secretRequests = yield* SecretRequests.SecretRequests;
  const desktopChannel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const manager = yield* PreviewManager.PreviewManager;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  return {
    // Without the desktop channel, a desktop tab lives on another machine; never read the value for it.
    refuseUnhostedTab: async (request: PreviewAutomationRequest) => {
      if (desktopChannel.available) return;
      const hosted =
        request.tabId === undefined
          ? server.latestThreadTab(request.threadId, request.agentSessionId)
          : server.tabs.get(server.keyOf(request.threadId, request.tabId));
      if (hosted) return;
      const { sessions } = await runPromise(
        manager.list({ threadId: ThreadId.make(request.threadId) }),
      );
      if (
        sessions.some(
          (session) =>
            session.runtime !== "server" &&
            (request.tabId === undefined || session.tabId === request.tabId),
        )
      ) {
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationVaultFillError",
          message: VAULT_FILL_FAILURE_MESSAGES.vault_unavailable_on_host,
          detail: "vault_unavailable_on_host",
        });
      }
    },
    type: (page: Page, input: unknown) => {
      const { secretRef, projectId, ...target } = input as PreviewAutomationTypeVaultSecretInput;
      const ref = { ref: secretRef, projectId };
      return typeSecret(page, target, {
        open: () => runPromise(secretRequests.openFill(ref)),
        spend: () => runPromise(secretRequests.spendFill(ref)),
      });
    },
  };
});
