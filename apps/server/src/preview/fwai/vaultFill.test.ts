import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import type * as Domains from "../../vault/domains.ts";
import {
  projectId,
  providerReference,
  threadId,
  turnItemId,
  withService,
} from "../../vault/VaultSecretRequests.testkit.ts";
import * as DesktopBrowserChannel from "../DesktopBrowserChannel.ts";
import * as PreviewManager from "../Manager.ts";
import * as VaultFill from "./vaultFill.ts";

/** The server browser's own fill operation, with no tabs of its own: the test hands it the page. */
const serverBrowserFill = VaultFill.make({
  tabs: new Map(),
  keyOf: (threadId, tabId) => `${threadId}:${tabId}`,
  latestThreadTab: () => undefined,
}).pipe(
  Effect.provide(
    Layer.mergeAll(DesktopBrowserChannel.layer, PreviewManager.layer).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fwai-vault-fill-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

describe("server browser secretRef typing", () => {
  const SECRET = "hunter2-vault-value";
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext();
    await context.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          new URL(route.request().url()).pathname === "/framed"
            ? '<iframe src="https://evil.test/login"></iframe>'
            : '<input aria-label="password" type="password">',
      }),
    );
    page = await context.newPage();
  });
  afterEach(async () => {
    await context.close();
  });

  const target = { selector: "input", clear: true, timeoutMs: 2_000 };
  const field = () => page.locator("input").inputValue();

  /** A ref bound to `site`; `spent` counts how often it was used up. */
  const ref = (
    site: Domains.FillSite,
    options: {
      readonly onOpen?: () => Promise<unknown>;
      readonly onSpend?: () => Promise<unknown>;
    } = {},
  ) => {
    const state = { spent: 0 };
    return {
      state,
      secret: {
        open: async () => {
          await options.onOpen?.();
          return { value: SECRET, site };
        },
        spend: async () => {
          state.spent += 1;
          await options.onSpend?.();
        },
      },
    };
  };
  const refused = (detail: unknown) => ({ tag: "PreviewAutomationVaultFillError", detail });

  effectIt.effect("an unsaved ref fills a page on the site it was asked on, then is used up", () =>
    withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => page.goto("https://login.example.com/session"));
          yield* service.answer({ threadId, turnItemId, answer: { type: "save", secret: SECRET } });
          const secretRef = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          const fill = yield* serverBrowserFill;
          yield* Effect.promise(() => fill.type(page, { ...target, secretRef, projectId }));
          expect(yield* Effect.promise(field)).toBe(SECRET);
          const again = yield* service.fillTarget({ ref: secretRef, projectId }).pipe(Effect.flip);
          expect(again.reason).toBe("ref_unavailable");
        }),
      { site: "login.example.com" },
    ),
  );

  effectIt.effect(
    "a value read through a secret provider fills only the site its card recorded",
    () =>
      withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "reference", reference: providerReference },
            });
            const secretRef = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            const fill = yield* serverBrowserFill;
            const typeInto = (url: string) =>
              Effect.promise(async () => {
                await page.goto(url);
                return fill.type(page, { ...target, secretRef, projectId }).then(
                  () => undefined,
                  (error: unknown) => error,
                );
              });
            expect(yield* typeInto("https://evil.example/login")).toMatchObject(
              refused({
                reason: "domain_mismatch",
                pageHost: "evil.example",
                allowedDomains: ["login.example.com"],
              }),
            );
            expect(yield* Effect.promise(field)).toBe("");
            // Refused before typing: the ref is kept for the right page.
            expect((yield* service.fillTarget({ ref: secretRef, projectId })).site).toEqual({
              type: "domains",
              domains: ["login.example.com"],
            });
            expect(yield* typeInto("https://login.example.com/session")).toBeUndefined();
            expect(yield* Effect.promise(field)).toBe("provider-password");
          }),
        { site: "login.example.com" },
      ),
  );

  it("a ref asked with no page open fills any https page, but never plain http", async () => {
    const any = ref({ type: "any" });
    await page.goto("http://login.example.test/");
    await expect(VaultFill.typeSecret(page, target, any.secret)).rejects.toMatchObject(
      refused("page_not_https"),
    );
    expect(await field()).toBe("");
    expect(any.state.spent).toBe(0);

    await page.goto("https://anything.example.org/");
    await VaultFill.typeSecret(page, target, any.secret);
    expect(await field()).toBe(SECRET);
    expect(any.state.spent).toBe(1);
  });

  it.each([
    { url: "https://example.com/login", domains: ["example.com"] },
    { url: "https://login.example.com/", domains: ["example.com"] },
    { url: "http://localhost:3000/", domains: ["localhost"] },
  ])("types into $url for $domains", async ({ url, domains }) => {
    await page.goto(url);
    await VaultFill.typeSecret(page, target, ref({ type: "domains", domains }).secret);
    expect(await field()).toBe(SECRET);
  });

  it("refuses another site and keeps the ref, which then fills on its own site", async () => {
    const bound = ref({ type: "domains", domains: ["example.com"] });
    for (const [url, detail] of [
      [
        "https://evil.test/",
        { reason: "domain_mismatch", pageHost: "evil.test", allowedDomains: ["example.com"] },
      ],
      [
        "https://bob.github.io/",
        { reason: "domain_mismatch", pageHost: "bob.github.io", allowedDomains: ["example.com"] },
      ],
      ["http://login.example.com/", "page_not_https"],
    ] as const) {
      await page.goto(url);
      await expect(VaultFill.typeSecret(page, target, bound.secret)).rejects.toMatchObject(
        refused(detail),
      );
      expect(await field()).toBe("");
    }
    expect(bound.state.spent).toBe(0);

    await page.goto("https://www.example.com/login");
    await VaultFill.typeSecret(page, target, bound.secret);
    expect(await field()).toBe(SECRET);
    expect(bound.state.spent).toBe(1);
  });

  it("refuses an entry whose site is not confirmed before touching the page", async () => {
    const unconfirmed = ref({ type: "unconfirmed" });
    await page.goto("https://example.com/login");
    await expect(VaultFill.typeSecret(page, target, unconfirmed.secret)).rejects.toMatchObject(
      refused("site_not_confirmed"),
    );
    expect(await field()).toBe("");
    expect(unconfirmed.state.spent).toBe(0);
  });

  it("refuses a value from a card with fields before touching the page", async () => {
    const fields = ref({ type: "none" });
    await page.goto("https://example.com/login");
    await expect(VaultFill.typeSecret(page, target, fields.secret)).rejects.toMatchObject(
      refused("not_for_pages"),
    );
    expect(await field()).toBe("");
    expect(fields.state.spent).toBe(0);
  });

  it("refuses when the page navigates away before typing, and keeps the ref", async () => {
    await page.goto("https://example.com/login");
    const moving = ref(
      { type: "domains", domains: ["example.com"] },
      { onOpen: () => page.goto("https://evil.test/login") },
    );
    await expect(VaultFill.typeSecret(page, target, moving.secret)).rejects.toMatchObject({
      tag: "PreviewAutomationVaultFillError",
    });
    expect(page.url()).toBe("https://evil.test/login");
    expect(await field()).toBe("");
    expect(moving.state.spent).toBe(0);
  });

  it("checks the frame that holds the field, not the top page", async () => {
    await page.goto("https://example.com/framed");
    const framed = page.frameLocator("iframe").locator("input");
    await framed.waitFor();
    await expect(
      VaultFill.typeSecret(
        page,
        { ...target, selector: "iframe >> internal:control=enter-frame >> input" },
        ref({ type: "domains", domains: ["example.com"] }).secret,
      ),
    ).rejects.toMatchObject({ tag: "PreviewAutomationVaultFillError" });
    expect(await framed.inputValue()).toBe("");
  });

  it("uses the ref up when typing starts but fails or times out", async () => {
    await page.goto("https://example.com/login");
    const failing = ref(
      { type: "domains", domains: ["example.com"] },
      // The field turns uneditable once the ref is spent, so typing waits until it times out.
      {
        onSpend: () =>
          page.evaluate(() => {
            const input = (
              globalThis as unknown as {
                document: { querySelector: (s: string) => { disabled: boolean } };
              }
            ).document.querySelector("input");
            input.disabled = true;
          }),
      },
    );
    const error = await VaultFill.typeSecret(
      page,
      { ...target, timeoutMs: 300 },
      failing.secret,
    ).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ tag: "PreviewAutomationExecutionError" });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(String((error as Error).message)).not.toContain(SECRET);
    expect(failing.state.spent).toBe(1);
  });
});
