import {
  type PreviewAutomationRequest,
  type PreviewAutomationTypeVaultSecretInput,
  ThreadId,
  VAULT_TOOL_FAILURE_MESSAGES,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Page } from "playwright-core";

import * as VaultService from "../../vault/VaultService.ts";
import * as DesktopBrowserChannel from "../DesktopBrowserChannel.ts";
import * as PreviewManager from "../Manager.ts";
import {
  DEFAULT_TIMEOUT_MS,
  pageAnswer,
  ServerBrowserOperationError,
  targetLocator,
  textTarget,
} from "../ServerBrowserPage.ts";

type TypeTarget = Omit<PreviewAutomationTypeVaultSecretInput, "entryId" | "tabId">;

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

const domainMismatch = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationVaultFillError",
    message: "That secret may not be typed into this page.",
    detail: "domain_mismatch",
  });

/**
 * Types a vault value only if the field's own frame is on an allowed origin, checked after the
 * value is read and again just before typing so a navigation in between refuses.
 */
export const typeSecret = async (
  page: Page,
  input: TypeTarget,
  secret: {
    readonly value: () => Promise<string>;
    readonly originAllowed: (url: string) => Promise<boolean>;
  },
) => {
  const value = await secret.value();
  const typing = await prepareTyping(page, input);
  const url = await typing.frameUrl();
  if (!(await secret.originAllowed(url))) throw domainMismatch();
  if ((await typing.frameUrl()) !== url) throw domainMismatch();
  // Playwright errors can echo call arguments; report none of this one's.
  await typing.insert(value).catch(() => {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: "The secret could not be typed into this field.",
    });
  });
};

/** The server browser's `typeVaultSecret` operation. */
export const make = Effect.fn("ServerBrowser.fwaiVaultFill")(function* (server: {
  readonly tabs: ReadonlyMap<string, unknown>;
  readonly keyOf: (threadId: string, tabId: string) => string;
  readonly latestThreadTab: (threadId: string, agentSessionId?: string) => unknown;
}) {
  const vault = yield* VaultService.VaultService;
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
          message: VAULT_TOOL_FAILURE_MESSAGES.vault_unavailable_on_host,
          detail: "vault_unavailable_on_host",
        });
      }
    },
    type: (page: Page, input: unknown) => {
      const { entryId, ...target } = input as PreviewAutomationTypeVaultSecretInput;
      return typeSecret(page, target, {
        value: () => runPromise(vault.readValue(entryId)),
        originAllowed: (url) => runPromise(vault.originAllowed({ id: entryId, url })),
      });
    },
  };
});
