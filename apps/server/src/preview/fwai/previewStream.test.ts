import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  ThreadShareId,
  type AuthAccountPrincipal,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerBrowser from "../ServerBrowser.ts";
import { routeLayer } from "../ServerBrowserStream.ts";

type AttachInput = Parameters<ServerBrowser.ServerBrowser["Service"]["attachViewer"]>[0];

// Upstream's ServerBrowserViewer gains setFrameCap (t3code#52822); a spread is not checked for excess.
const laterViewerMethods = { setFrameCap: () => Effect.void };

const OPERATOR = [AuthOrchestrationReadScope, AuthPreviewOperateScope];

const serve = (scopes: ReadonlyArray<AuthEnvironmentScope>, principal?: AuthAccountPrincipal) =>
  Effect.gen(function* () {
    const attachments: Array<AttachInput> = [];
    const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
    yield* Queue.offer(output, { _tag: "viewport", width: 1280, height: 800 });
    const browser = ServerBrowser.ServerBrowser.of({
      clearProfile: () => Effect.void,
      profileReporter: Effect.succeed(() => Effect.void),
      openDownload: () => Effect.succeedNone,
      answerFileChooser: () => Effect.succeed(false),
      attachViewer: (input) =>
        Effect.sync(() => {
          attachments.push(input);
          return {
            output,
            setPaused: () => Effect.void,
            input: () => Effect.void,
            ...laterViewerMethods,
          };
        }),
    });
    const auth = Layer.merge(
      Layer.mock(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("phone-session"),
            subject: "stream-test",
            method: "bearer-access-token",
            scopes,
            ...(principal ? { principal } : {}),
          }),
      }),
      Layer.mock(SessionStore.SessionStore, {
        cookieName: "test",
        legacyCookieName: undefined,
        awaitInvalidation: () => Effect.never,
      }),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(
        routeLayer.pipe(
          Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
          Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(auth)),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const url = (query: string) =>
      `${origin}/api/preview-stream/ws?threadId=thread&tabId=tab&${query}`;
    const connect = Effect.fn(function* (query: string) {
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => new WebSocket(url(query))),
        (socket) => Effect.sync(() => socket.close()),
      );
      const messages = yield* Queue.unbounded<unknown>();
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") Queue.offerUnsafe(messages, JSON.parse(event.data));
      });
      yield* Effect.promise(
        () => new Promise((resolve) => socket.addEventListener("open", resolve, { once: true })),
      );
      return { socket, messages };
    });
    /** Whether the socket opens or is refused; a refused upgrade never opens. */
    const outcome = (query: string) =>
      Effect.callback<"opened" | "refused">((resume) => {
        const socket = new WebSocket(url(query));
        socket.addEventListener("open", () => resume(Effect.succeed("opened")));
        socket.addEventListener("close", () => resume(Effect.succeed("refused")));
        return Effect.sync(() => socket.close());
      });
    return { attachments, connect, outcome };
  });

it.effect.each([
  {
    name: "an operating session's viewer resumes under its own session",
    scopes: OPERATOR,
    query: "resumeId=phone-1234",
    resumeKey: "phone-session:phone-1234",
  },
  {
    name: "a read-only session's viewer gets no resume key",
    scopes: [AuthOrchestrationReadScope],
    query: "resumeId=phone-1234",
    resumeKey: undefined,
  },
  {
    name: "a passive viewer gets no resume key",
    scopes: OPERATOR,
    query: "resumeId=phone-1234&interactive=false",
    resumeKey: undefined,
  },
])("$name", ({ scopes, query, resumeKey }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { attachments, connect } = yield* serve(scopes);
      const { messages } = yield* connect(query);
      yield* Queue.take(messages);
      expect(attachments).toHaveLength(1);
      expect(attachments[0]?.resumeKey).toBe(resumeKey);
    }),
  ),
);

it.effect("a collaborator's session is refused before upgrade, resume id or not", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const collaborator: AuthAccountPrincipal = {
        accountId: "user-bob",
        organization: null,
        shareIds: [ThreadShareId.make("share:bob")],
      };
      const { attachments, outcome } = yield* serve(OPERATOR, collaborator);
      expect(yield* outcome("resumeId=phone-1234")).toBe("refused");
      expect(yield* outcome("")).toBe("refused");
      expect(attachments).toEqual([]);
    }),
  ),
);
