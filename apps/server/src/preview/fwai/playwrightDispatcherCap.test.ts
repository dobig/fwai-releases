// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a real node:http server feeds a real Chromium, whose page code calls fetch.
import { chromium, type Browser, type Page, type Request } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

// patches/playwright-core@1.64.1.patch: the in-process server browser keeps at most 1,000
// request and response objects. Navigation requests have their own bucket, so subresource
// churn cannot evict one still in flight and hand its later events a new Request object.
const CAP = 1_000;
const STORM = 2_500;

interface ClientObject {
  readonly _type: string;
  readonly _initializer: { readonly isNavigationRequest?: boolean };
}

const retained = (page: Page, matches: (object: ClientObject) => boolean) => {
  const objects = (page as unknown as { _connection: { _objects: Map<string, ClientObject> } })
    ._connection._objects;
  let count = 0;
  for (const object of objects.values()) if (matches(object)) count++;
  return count;
};

const deferred = <A>() => {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => (resolve = done));
  return { promise, resolve };
};

const countRequests = (page: Page, target: number) => {
  const seen = deferred<void>();
  let count = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/r" && ++count === target) seen.resolve();
  });
  return seen.promise;
};

const storm = (page: Page, total: number) =>
  page.evaluate(async (total) => {
    for (let start = 0; start < total; start += 100) {
      await Promise.all(
        Array.from({ length: Math.min(100, total - start) }, (_, offset) =>
          fetch(`/r?i=${start + offset}`).then((response) => response.text()),
        ),
      );
    }
  }, total);

describe("server browser Playwright dispatcher cap", () => {
  let browser: Browser;
  let page: Page;
  let server: NodeHttp.Server;
  let base: string;
  let onHang: (response: NodeHttp.ServerResponse) => void;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = NodeHttp.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      if (pathname === "/hang") return onHang(response);
      response.writeHead(200, { "content-type": pathname === "/" ? "text/html" : "text/plain" });
      response.end(pathname === "/" ? "<!doctype html><title>storm</title>" : "ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  });

  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
  });

  beforeEach(async () => {
    page = await browser.newPage();
    await page.goto(`${base}/`);
  });

  afterEach(async () => {
    await page.close();
  });

  it("keeps at most 1,000 request and response objects after many more requests", async () => {
    const seen = countRequests(page, STORM);
    page.on("response", () => {});
    await storm(page, STORM);
    await seen;
    // Any disposal sent before this reply has reached the client.
    await page.evaluate(() => 0);

    const subresourceRequests = retained(
      page,
      (object) => object._type === "Request" && !object._initializer.isNavigationRequest,
    );
    expect(subresourceRequests).toBeLessThanOrEqual(CAP);
    expect(retained(page, (object) => object._type === "Response")).toBeLessThanOrEqual(CAP);
  });

  it("keeps a pending navigation request through subresource churn", async () => {
    const hangArrived = deferred<NodeHttp.ServerResponse>();
    let failing = false;
    onHang = (response) => {
      if (failing) response.socket?.destroy();
      else hangArrived.resolve(response);
    };
    const navigationStarted = deferred<Request>();
    const navigationFailed = deferred<Request>();
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.url().endsWith("/hang"))
        navigationStarted.resolve(request);
    });
    page.on("requestfailed", (request) => {
      if (request.url().endsWith("/hang")) navigationFailed.resolve(request);
    });
    // A frame with a navigation in flight runs no evaluate, so another tab makes the churn.
    const other = await browser.newPage();
    await other.goto(`${base}/`);
    const seen = countRequests(other, STORM);

    const navigation = page.goto(`${base}/hang`).catch(() => undefined);
    const hang = await hangArrived.promise;
    const started = await navigationStarted.promise;
    await storm(other, STORM);
    await seen;
    failing = true;
    hang.socket?.destroy();

    expect(await navigationFailed.promise).toBe(started);
    await navigation;
    await other.close();
  });

  it("keeps the 100,000 cap for JS handles", async () => {
    const handles = await Promise.all(
      Array.from({ length: CAP + 100 }, () => page.evaluateHandle(() => ({}))),
    );
    await page.evaluate(() => 0);

    expect(retained(page, (object) => object._type === "JSHandle")).toBeGreaterThanOrEqual(
      handles.length,
    );
  });
});
