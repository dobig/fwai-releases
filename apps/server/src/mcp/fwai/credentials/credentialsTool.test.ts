// fwai_credentials from the tool call to the real settings service and issue tracker connections:
// each saved credential is set and removed, and reads say only whether one is saved.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiCredentialsView,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  SecretRequestError,
  SourceControlProviderKind,
  SourceControlSignInError,
  ThreadId,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpServer } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiMcpToolList from "../../../../testkit/fwai/FwaiMcpToolList.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as IssueTrackerConnections from "../../../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlSignIn from "../../../sourceControl/SourceControlSignIn.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as CredentialsHandlers from "./handlers.ts";
import { CredentialsToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:credentials-tool");
const projectId = ProjectId.make("project:credentials-tool");
const LINEAR = IssueTrackerKind.make("linear");
const GITHUB = SourceControlProviderKind.make("github");
const BITBUCKET = SourceControlProviderKind.make("bitbucket");
const TOKEN = "ghp_fixture_token_5521";
const KEY = "sk-fixture-key-9042";
const ref = SecretRef.make("secret-ref:credentials");
const retryRef = SecretRef.make("secret-ref:credentials-retry");
/** A host whose sign-in the user has not approved yet. */
const SLOW_HOST = "slow.acme.test";

const unexpected = (method: string) => () => Effect.die(`unexpected ${method}`);
const linear: StandaloneIssueTrackerApi = {
  kind: LINEAR,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "API key", helpUrl: null },
  },
  getViewer: unexpected("getViewer"),
  listIssues: unexpected("listIssues"),
  getIssue: unexpected("getIssue"),
  getComments: unexpected("getComments"),
  parseIssueUrl: () => null,
  probeCredential: () =>
    Effect.succeed({ account: "ada@acme.test", scopes: [{ key: "ENG", name: "Engineering" }] }),
};

const signInLayer = Layer.effect(
  SourceControlSignIn.SourceControlSignIn,
  Effect.map(Ref.make(new Set<string>()), (started) =>
    SourceControlSignIn.SourceControlSignIn.of({
      start: (input) =>
        Ref.update(started, (hosts) => new Set(hosts).add(input.host)).pipe(
          Effect.as({
            userCode: "ABCD-1234",
            verificationUri: "https://github.com/login/device",
            expiresAt: 1,
          }),
        ),
      wait: (input) =>
        Effect.flatMap(Ref.get(started), (hosts) =>
          !hosts.has(input.host)
            ? Effect.fail(
                new SourceControlSignInError({
                  provider: input.provider,
                  host: input.host,
                  reason: "not-started",
                  detail: "No sign-in is waiting for this host.",
                }),
              )
            : input.host === SLOW_HOST
              ? Effect.never
              : Ref.update(started, (current) => {
                  const next = new Set(current);
                  next.delete(input.host);
                  return next;
                }).pipe(Effect.as({ account: "octocat" })),
        ),
      cancel: (input) =>
        Ref.update(started, (hosts) => {
          const next = new Set(hosts);
          next.delete(input.host);
          return next;
        }),
      access: unexpected("access"),
      starred: unexpected("starred"),
      star: unexpected("star"),
    }),
  ),
);

// The forge CLIs' discovery, as the Settings page reads it, without running them.
const registryLayer = Layer.succeed(SourceControlProviderRegistry.SourceControlProviderRegistry, {
  discover: Effect.succeed([
    {
      kind: GITHUB,
      label: "GitHub",
      status: "available",
      version: Option.some("gh version 2.80.0"),
      installHint: "Install gh.",
      detail: Option.none(),
      appSignIn: true,
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
        accounts: [
          { host: "github.com", account: "octocat", active: true, authenticated: true },
          { host: "github.com", account: "hubot", active: false, authenticated: true },
          {
            host: "github.com",
            account: "ci-bot",
            active: false,
            authenticated: true,
            environmentVariable: "GH_TOKEN",
          },
        ],
      },
    },
    {
      kind: BITBUCKET,
      label: "Bitbucket",
      status: "available",
      version: Option.none(),
      installHint: "Save a token.",
      detail: Option.none(),
      auth: {
        status: "unauthenticated",
        account: Option.none(),
        host: Option.none(),
        detail: Option.none(),
      },
    },
  ]),
} as Partial<
  SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]
> as SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]);

const layer = (() => {
  const foundation = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-credentials-tool-" }),
    Layer.succeed(
      IssueTrackerRegistry.IssueTrackerRegistry,
      IssueTrackerRegistry.fromTrackers([linear]),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const stores = Layer.mergeAll(ServerSecretStore.layer, IssueTrackerBindings.layer).pipe(
    Layer.provideMerge(foundation),
  );
  const services = Layer.mergeAll(
    ServerSettings.layer.pipe(Layer.provide(ManagedPolicy.layerTest())),
    IssueTrackerConnections.layer,
    signInLayer,
    registryLayer,
    // Cards the user answered for this thread's project; each ref is spent once.
    Layer.effect(
      SecretRequests.SecretRequests,
      Effect.map(
        Ref.make(new Set<SecretRef>()),
        (spent) =>
          ({
            consume: (input: { readonly ref: SecretRef; readonly projectId: ProjectId }) =>
              Ref.modify(spent, (used) =>
                (input.ref === ref || input.ref === retryRef) &&
                input.projectId === projectId &&
                !used.has(input.ref)
                  ? [true, new Set(used).add(input.ref)]
                  : [false, used],
              ).pipe(
                Effect.flatMap((fresh) =>
                  fresh
                    ? Effect.succeed(KEY)
                    : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
                ),
              ),
          }) as Partial<
            SecretRequests.SecretRequests["Service"]
          > as SecretRequests.SecretRequests["Service"],
      ),
    ),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: (id: ThreadId) => Effect.succeed({ ...liveThreadShell(id), projectId }),
    } as Partial<
      ThreadManagementService.ThreadManagementService["Service"]
    > as ThreadManagementService.ThreadManagementService["Service"]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:credentials-tool"),
      requestNamespace: "provider:credentials-tool",
      thread: {
        threadId,
        providerSessionId: "provider:credentials-tool",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
  ).pipe(Layer.provideMerge(stores));
  return McpToolAccess.HandlersLayer.layer(CredentialsHandlers.layer).pipe(
    Layer.provideMerge(services),
  );
})();

const callCredentials = (params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* CredentialsToolkit;
    const results = yield* toolkit
      .handle("fwai_credentials", params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    const result = (results.at(-1)?.result ?? {}) as Record<string, unknown>;
    const text = JSON.stringify(result);
    for (const secret of [TOKEN, KEY, "lin_api_fixture"]) expect(text).not.toContain(secret);
    return result;
  });

const read = callCredentials({ action: "read" }).pipe(
  Effect.map((result) => result as unknown as FwaiCredentialsView),
);

const settingsNow = Effect.flatMap(ServerSettings.ServerSettingsService, (s) => s.getSettings);

it.layer(layer)("fwai_credentials", (it) => {
  it.effect("reads every source control host and saves and removes a host token", () =>
    Effect.gen(function* () {
      const before = yield* read;
      expect(before.sourceControl.find((entry) => entry.kind === "github")).toEqual({
        kind: "github",
        label: "GitHub",
        cli: "available",
        auth: { status: "authenticated", account: "octocat", host: "github.com" },
        appSignIn: true,
        accounts: [
          { host: "github.com", account: "octocat", active: true, authenticated: true },
          { host: "github.com", account: "hubot", active: false, authenticated: true },
          {
            host: "github.com",
            account: "ci-bot",
            active: false,
            authenticated: true,
            environmentVariable: "GH_TOKEN",
          },
        ],
        tokenHosts: [],
        signInHosts: [],
        hosts: {},
      });
      // A host without CLI logins or tokens shows its own settings instead.
      expect(before.sourceControl.find((entry) => entry.kind === "bitbucket")).toEqual({
        kind: "bitbucket",
        label: "Bitbucket",
        cli: "available",
        auth: { status: "unauthenticated" },
        appSignIn: false,
        accounts: [],
        settings: { accessToken: { stored: false }, email: "", apiToken: { stored: false } },
      });

      expect(
        yield* callCredentials({
          action: "source_control_token",
          provider: "github",
          host: "GHE.acme.test",
          secret: { value: TOKEN },
        }),
      ).toEqual({ ok: true });
      expect((yield* settingsNow).sourceControlHosts.github?.tokens).toEqual({
        "ghe.acme.test": TOKEN,
      });
      const github = (view: FwaiCredentialsView) =>
        view.sourceControl.find((entry) => entry.kind === "github");
      expect(github(yield* read)?.tokenHosts).toEqual(["ghe.acme.test"]);

      yield* callCredentials({
        action: "source_control_token",
        provider: "github",
        host: "ghe.acme.test",
        secret: null,
      });
      expect(github(yield* read)?.tokenHosts).toEqual([]);
      expect(
        yield* callCredentials({
          action: "source_control_token",
          provider: "bitbucket",
          host: "bitbucket.org",
          secret: null,
        }),
      ).toMatchObject({ code: "invalid_request" });
    }),
  );

  it.effect("starts, waits for, cancels and signs out of a source control sign-in", () =>
    Effect.gen(function* () {
      const target = { provider: "github", host: "github.com" };
      expect(yield* callCredentials({ action: "source_control_sign_in_start", ...target })).toEqual(
        {
          signIn: {
            userCode: "ABCD-1234",
            verificationUri: "https://github.com/login/device",
            expiresAt: 1,
          },
        },
      );
      expect(yield* callCredentials({ action: "source_control_sign_in_wait", ...target })).toEqual({
        signedIn: "octocat",
      });
      yield* callCredentials({ action: "source_control_sign_in_start", ...target });
      expect(
        yield* callCredentials({ action: "source_control_sign_in_cancel", ...target }),
      ).toEqual({ ok: true });
      expect(
        yield* callCredentials({ action: "source_control_sign_in_wait", ...target }),
      ).toMatchObject({ code: "invalid_request" });

      // The sessions the sign-in keeps, as the driver saves them.
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        sourceControlHosts: {
          github: { signIns: { "github.com": "session-a", "ghe.acme.test": "session-b" } },
        },
      });
      const github = (view: FwaiCredentialsView) =>
        view.sourceControl.find((entry) => entry.kind === "github");
      expect(github(yield* read)?.signInHosts).toEqual(["github.com", "ghe.acme.test"]);
      expect(yield* callCredentials({ action: "source_control_sign_out", ...target })).toEqual({
        ok: true,
      });
      // The whole map is replaced; the other host keeps its session.
      expect((yield* settingsNow).sourceControlHosts.github?.signIns).toEqual({
        "github.com": "",
        "ghe.acme.test": "session-b",
      });
      expect(github(yield* read)?.signInHosts).toEqual(["ghe.acme.test"]);
      expect(
        yield* callCredentials({
          action: "source_control_sign_out",
          provider: "bitbucket",
          host: "bitbucket.org",
        }),
      ).toMatchObject({ code: "invalid_request" });
    }),
  );

  it.effect("returns waiting when a sign-in is not approved within one call", () =>
    Effect.gen(function* () {
      const target = { provider: "github", host: SLOW_HOST };
      yield* callCredentials({ action: "source_control_sign_in_start", ...target });
      const waiting = yield* Effect.forkChild(
        callCredentials({ action: "source_control_sign_in_wait", ...target }),
      );
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(waiting)).toEqual({ waiting: true });
      yield* callCredentials({ action: "source_control_sign_in_cancel", ...target });
    }),
  );

  it.effect("picks a host's CLI account and turns hosts off and on, keeping other hosts", () =>
    Effect.gen(function* () {
      const hosts = Effect.map(
        read,
        (view) => view.sourceControl.find((entry) => entry.kind === "github")?.hosts,
      );
      const choose = (params: Record<string, unknown>) =>
        callCredentials({ action: "source_control_account", provider: "github", ...params });

      expect(yield* choose({ host: "github.com", account: "hubot" })).toEqual({ ok: true });
      expect(yield* choose({ host: "ghe.acme.test", enabled: false })).toEqual({ ok: true });
      expect(yield* hosts).toEqual({
        "github.com": { account: "hubot", enabled: true },
        "ghe.acme.test": { enabled: false },
      });
      // A login a token variable signs in, or one the CLI does not have, cannot be picked.
      for (const account of ["ci-bot", "nobody"]) {
        expect(yield* choose({ host: "github.com", account })).toMatchObject({
          code: "invalid_request",
        });
      }

      yield* choose({ host: "github.com", account: null });
      yield* choose({ host: "ghe.acme.test", enabled: true });
      expect(yield* hosts).toEqual({});
      expect(yield* choose({ host: "github.com" })).toMatchObject({ code: "invalid_request" });
    }),
  );

  it.effect("sets and clears a host's own settings, secret or not", () =>
    Effect.gen(function* () {
      const bitbucket = Effect.map(
        read,
        (view) => view.sourceControl.find((entry) => entry.kind === "bitbucket")?.settings,
      );
      const set = (params: Record<string, unknown>) =>
        callCredentials({ action: "source_control_setting", provider: "bitbucket", ...params });

      expect(yield* set({ field: "accessToken", secret: { value: TOKEN } })).toEqual({ ok: true });
      expect(yield* set({ field: "email", value: "ada@acme.test" })).toEqual({ ok: true });
      expect(yield* bitbucket).toEqual({
        accessToken: { stored: true },
        email: "ada@acme.test",
        apiToken: { stored: false },
      });
      expect((yield* settingsNow).sourceControlHosts.bitbucket?.accessToken).toBe(TOKEN);
      // A secret field takes `secret`, any other `value`.
      expect(yield* set({ field: "email", secret: { value: "x" } })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* set({ field: "nope", value: "x" })).toMatchObject({
        code: "invalid_request",
      });

      yield* set({ field: "accessToken", secret: null });
      yield* set({ field: "email", value: null });
      expect(yield* bitbucket).toEqual({
        accessToken: { stored: false },
        email: "",
        apiToken: { stored: false },
      });
    }),
  );

  it.effect("sets a speech key from a request_secret ref and removes it", () =>
    Effect.gen(function* () {
      yield* callCredentials({
        action: "speech_key",
        provider: "openai",
        secret: { secretRef: ref },
      });
      expect((yield* settingsNow).cloudSpeechCredentials.openai).toBe(KEY);
      expect((yield* read).speech).toMatchObject({
        openai: { stored: true },
        xai: { stored: false },
      });
      yield* callCredentials({ action: "speech_key", provider: "openai", secret: null });
      expect((yield* read).speech).toMatchObject({ openai: { stored: false } });
      expect(yield* callCredentials({ action: "speech_key", provider: "openai" })).toMatchObject({
        code: "invalid_request",
      });
    }),
  );

  it.effect("spends a request_secret ref only on a call that passes its checks", () =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make("retry");
      const refused = yield* callCredentials({
        action: "text_generator",
        id,
        textGenerator: { kind: "openaiCompatible", baseUrl: "ftp://llm.acme.test" },
        secret: { secretRef: retryRef },
      });
      expect(refused).toMatchObject({ code: "invalid_request" });
      // The retry gets the value the user typed; the card does not have to be asked again.
      yield* callCredentials({
        action: "text_generator",
        id,
        textGenerator: { kind: "openaiCompatible", baseUrl: "https://llm.acme.test/v1" },
        secret: { secretRef: retryRef },
      });
      expect((yield* settingsNow).textGenerators[id]?.apiKey).toBe(KEY);
      expect(
        yield* callCredentials({
          action: "speech_key",
          provider: "openai",
          secret: { secretRef: retryRef },
        }),
      ).toMatchObject({ code: "invalid_request" });
      yield* callCredentials({ action: "text_generator", id, textGenerator: null });
    }),
  );

  it.effect("edits a text generator keeping its key, and drops the key for a new URL", () =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make("router");
      yield* callCredentials({
        action: "text_generator",
        id,
        textGenerator: { kind: "openaiCompatible", baseUrl: "https://llm.acme.test/v1" },
        secret: { value: KEY },
      });
      expect((yield* read).textGenerators[id]).toEqual({
        kind: "openaiCompatible",
        baseUrl: "https://llm.acme.test/v1",
        enabled: true,
        apiKey: { stored: true },
      });
      yield* callCredentials({
        action: "text_generator",
        id,
        textGenerator: {
          kind: "openaiCompatible",
          label: "Router",
          baseUrl: "https://llm.acme.test/v1",
          enabled: false,
        },
      });
      expect((yield* settingsNow).textGenerators[id]).toMatchObject({
        label: "Router",
        enabled: false,
        apiKey: KEY,
      });
      // The saved key is never sent to an address the user did not save it for.
      yield* callCredentials({
        action: "text_generator",
        id,
        textGenerator: { kind: "openaiCompatible", baseUrl: "http://127.0.0.1:19999" },
      });
      expect((yield* read).textGenerators[id]).toMatchObject({
        baseUrl: "http://127.0.0.1:19999",
        apiKey: { stored: false },
      });
      expect(
        yield* callCredentials({
          action: "text_generator",
          id,
          textGenerator: { kind: "openaiCompatible", baseUrl: "ftp://llm.acme.test" },
        }),
      ).toMatchObject({ code: "invalid_request" });
      yield* callCredentials({ action: "text_generator", id, textGenerator: null });
      expect((yield* read).textGenerators).toEqual({});
    }),
  );

  it.effect("edits a usage limit source keeping its key, and drops the key for a new URL", () =>
    Effect.gen(function* () {
      const id = UsageLimitSourceId.make("hub");
      yield* callCredentials({
        action: "usage_limit_source",
        id,
        usageLimitSource: { kind: "cliproxy", url: "http://127.0.0.1:8317" },
        secret: { value: KEY },
      });
      expect((yield* read).usageLimitSources[id]).toEqual({
        kind: "cliproxy",
        url: "http://127.0.0.1:8317",
        enabled: true,
        managementKey: { stored: true },
      });
      yield* callCredentials({
        action: "usage_limit_source",
        id,
        usageLimitSource: { kind: "cliproxy", url: "http://127.0.0.1:8317", enabled: false },
      });
      expect((yield* settingsNow).usageLimitSources[id]).toMatchObject({
        enabled: false,
        managementKey: KEY,
      });
      yield* callCredentials({
        action: "usage_limit_source",
        id,
        usageLimitSource: { kind: "cliproxy", url: "http://127.0.0.1:8318" },
      });
      expect((yield* read).usageLimitSources[id]).toMatchObject({
        url: "http://127.0.0.1:8318",
        managementKey: { stored: false },
      });
      yield* callCredentials({ action: "usage_limit_source", id, usageLimitSource: null });
      expect((yield* read).usageLimitSources).toEqual({});
    }),
  );

  it.effect("connects an issue tracker, binds and unbinds a project, then disconnects", () =>
    Effect.gen(function* () {
      const connected = yield* callCredentials({
        action: "issue_tracker_connect",
        provider: "linear",
        secret: { value: "lin_api_fixture" },
      });
      expect(connected).toMatchObject({
        issueTracker: { tracker: "linear", connected: true, account: "ada@acme.test" },
      });
      expect(
        yield* callCredentials({
          action: "issue_tracker_bind",
          provider: "linear",
          projectId,
          binding: { scope: "ENG" },
        }),
      ).toEqual({ ok: true });
      expect((yield* read).issueTrackers).toMatchObject({
        trackers: [{ tracker: "linear", connected: true }],
        bindings: { [projectId]: { tracker: "linear", scope: "ENG" } },
      });
      yield* callCredentials({ action: "issue_tracker_bind", projectId, binding: null });
      expect((yield* read).issueTrackers.bindings).toEqual({});

      yield* callCredentials({
        action: "issue_tracker_bind",
        provider: "linear",
        projectId,
        binding: { scope: "ENG" },
      });
      yield* callCredentials({ action: "issue_tracker_connect", provider: "linear", secret: null });
      expect((yield* read).issueTrackers).toMatchObject({
        trackers: [{ tracker: "linear", connected: false }],
        bindings: {},
      });
    }),
  );
});

it.effect("is fwai_credentials in source and fwai_code_credentials to agents", () =>
  Effect.gen(function* () {
    expect(Object.keys(CredentialsToolkit.tools)).toEqual(["fwai_credentials"]);
    const names = (yield* McpServer.McpServer).tools.map(({ tool }) => tool.name);
    expect(names).toContain("fwai_code_credentials");
    expect(names).not.toContain("fwai_credentials");
  }).pipe(Effect.provide(FwaiMcpToolList.layerRegisteredTools)),
);
