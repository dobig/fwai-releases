// oxlint-disable effecttsgo/node-builtin-import -- Tests write root env files and stage files directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  describeFwaiDevEndpoints,
  FWAI_ACCOUNT_FREE_ENV,
  fwaiMobileDevEndpointsEnv,
  FwaiDevEndpointsError,
  resolveFwaiDevEndpoints,
} from "./fwai-dev-endpoints.ts";
import { loadRepoEnv } from "./public-config.ts";

const STAGES_DIR = NodePath.resolve(import.meta.dirname, "../../deploy/stages");
const stageFile = (stage: string) =>
  NodeUtil.parseEnv(NodeFS.readFileSync(NodePath.join(STAGES_DIR, `${stage}.env`), "utf8"));
const DEV = stageFile("dev");
const STAGING = stageFile("staging");
const PROD = stageFile("prod");

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

const PAIR_ENV =
  "T3CODE_FWAI_GATEWAY_URL=https://gateway.root.test\nT3CODE_RELAY_URL=https://relay.root.test\n";

describe("resolveFwaiDevEndpoints", () => {
  it("uses deploy/stages/dev.env when nothing is configured", () => {
    const endpoints = resolveFwaiDevEndpoints({ shellEnv: {}, repoRoot: makeRepo() });

    expect(endpoints).toMatchObject({
      stage: "dev",
      source: "default",
      gatewayUrl: DEV.FWAI_GATEWAY_URL,
      relayUrl: DEV.FWAI_RELAY_URL,
    });
    expect(endpoints.env).toMatchObject({
      T3CODE_FWAI_GATEWAY_URL: DEV.FWAI_GATEWAY_URL,
      VITE_T3CODE_FWAI_GATEWAY_URL: DEV.FWAI_GATEWAY_URL,
      EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL: DEV.FWAI_GATEWAY_URL,
      T3CODE_RELAY_URL: DEV.FWAI_RELAY_URL,
      VITE_T3CODE_RELAY_URL: DEV.FWAI_RELAY_URL,
      T3CODE_FWAI_CLIENT_ID: DEV.FWAI_CLIENT_ID,
      T3CODE_FWAI_DEV_STACK: "default",
    });
    expect(endpoints.env.T3CODE_FWAI_CLOUD_URL).toBeUndefined();
  });

  it("takes the pair from .env, and .env.local over .env", () => {
    const repoRoot = makeRepo({ ".env": PAIR_ENV });
    expect(resolveFwaiDevEndpoints({ shellEnv: {}, repoRoot })).toMatchObject({
      stage: undefined,
      source: ".env",
      gatewayUrl: "https://gateway.root.test",
      relayUrl: "https://relay.root.test",
    });

    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      `T3CODE_FWAI_GATEWAY_URL=${STAGING.FWAI_GATEWAY_URL}\nT3CODE_RELAY_URL=${STAGING.FWAI_RELAY_URL}\n`,
    );
    const endpoints = resolveFwaiDevEndpoints({ shellEnv: {}, repoRoot });
    expect(endpoints).toMatchObject({ stage: "staging", source: ".env.local" });
    expect(endpoints.env.T3CODE_FWAI_DEV_STACK).toBe("chosen");
  });

  it("lets the shell override .env", () => {
    const repoRoot = makeRepo({ ".env": PAIR_ENV });
    expect(
      resolveFwaiDevEndpoints({
        shellEnv: {
          T3CODE_FWAI_GATEWAY_URL: "https://gateway.shell.test",
          VITE_T3CODE_RELAY_URL: "https://relay.shell.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      source: "environment",
      gatewayUrl: "https://gateway.shell.test",
      relayUrl: "https://relay.shell.test",
    });
    expect(
      resolveFwaiDevEndpoints({ shellEnv: { T3CODE_FWAI_DEV_STAGE: "staging" }, repoRoot }),
    ).toMatchObject({ stage: "staging", source: "environment" });
  });

  it("refuses a gateway without a relay, or a relay without a gateway, at any level", () => {
    const pairedEnv = makeRepo({ ".env": PAIR_ENV });
    // The shell's gateway must not be paired with .env's relay.
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_GATEWAY_URL: "https://gateway.shell.test" },
        repoRoot: pairedEnv,
      }),
    ).toThrow(
      new FwaiDevEndpointsError(
        "environment sets T3CODE_FWAI_GATEWAY_URL without T3CODE_RELAY_URL. Set both to use your own stack, or remove it to use the dev stack (deploy/stages/dev.env).",
      ),
    );
    // The old .env.example set only the gateway.
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: {},
        repoRoot: makeRepo({ ".env": `T3CODE_FWAI_GATEWAY_URL=${PROD.FWAI_GATEWAY_URL}\n` }),
      }),
    ).toThrow(/^\.env sets T3CODE_FWAI_GATEWAY_URL without T3CODE_RELAY_URL/);
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: {},
        repoRoot: makeRepo({ ".env.local": "VITE_T3CODE_RELAY_URL=https://relay.local.test\n" }),
      }),
    ).toThrow(/^\.env\.local sets T3CODE_RELAY_URL without T3CODE_FWAI_GATEWAY_URL/);
  });

  it("switches stacks with --stage, and reaches prod only when it is named", () => {
    const repoRoot = makeRepo({ ".env": PAIR_ENV });
    expect(resolveFwaiDevEndpoints({ shellEnv: {}, stage: "staging", repoRoot })).toMatchObject({
      stage: "staging",
      source: "--stage, over .env",
      gatewayUrl: STAGING.FWAI_GATEWAY_URL,
      relayUrl: STAGING.FWAI_RELAY_URL,
    });
    expect(resolveFwaiDevEndpoints({ shellEnv: {}, stage: "prod", repoRoot }).env).toMatchObject({
      T3CODE_FWAI_GATEWAY_URL: PROD.FWAI_GATEWAY_URL,
      T3CODE_RELAY_URL: PROD.FWAI_RELAY_URL,
      T3CODE_FWAI_CLOUD_URL: PROD.FWAI_CLOUD_URL,
    });
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_RELAY_URL: "https://relay.shell.test" },
        stage: "staging",
        repoRoot,
      }),
    ).toThrow(FwaiDevEndpointsError);
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_DEV_STAGE: "production" },
        repoRoot: makeRepo(),
      }),
    ).toThrow('environment: unknown stage "production"; use dev, staging, prod, none.');
  });

  it("says when --stage overrides .env, and refuses a different T3CODE_FWAI_DEV_STAGE in the shell", () => {
    const repoRoot = makeRepo({ ".env": "T3CODE_FWAI_DEV_STAGE=dev\n" });
    const endpoints = resolveFwaiDevEndpoints({ shellEnv: {}, stage: "staging", repoRoot });
    expect(endpoints).toMatchObject({ stage: "staging", source: "--stage, over .env" });
    expect(describeFwaiDevEndpoints(endpoints)).toBe(
      `fwai stack=staging (from --stage, over .env) gateway=${STAGING.FWAI_GATEWAY_URL} relay=${STAGING.FWAI_RELAY_URL}`,
    );
    expect(
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_DEV_STAGE: "staging" },
        stage: "staging",
        repoRoot,
      }).source,
    ).toBe("--stage, over .env");
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_DEV_STAGE: "dev" },
        stage: "none",
        repoRoot,
      }),
    ).toThrow("--stage none and T3CODE_FWAI_DEV_STAGE=dev in the environment disagree; use one.");
  });
});

describe("the account-free stage", () => {
  it("leaves gateway and relay unset, over .env's pair", () => {
    const repoRoot = makeRepo({ ".env": PAIR_ENV });
    for (const endpoints of [
      resolveFwaiDevEndpoints({ shellEnv: {}, stage: "none", repoRoot }),
      resolveFwaiDevEndpoints({ shellEnv: { T3CODE_FWAI_DEV_STAGE: "none" }, repoRoot }),
    ]) {
      expect(endpoints).toMatchObject({
        stage: "none",
        gatewayUrl: undefined,
        relayUrl: undefined,
      });
      // Empty, so app.config.ts and the dev servers do not fall back to .env's URLs.
      expect(endpoints.env).toMatchObject({
        T3CODE_FWAI_GATEWAY_URL: "",
        EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL: "",
        T3CODE_RELAY_URL: "",
        VITE_T3CODE_RELAY_URL: "",
        T3CODE_FWAI_CLOUD_URL: "",
        T3CODE_FWAI_DEV_STACK: "none",
      });
    }
    expect(
      describeFwaiDevEndpoints(resolveFwaiDevEndpoints({ shellEnv: {}, stage: "none", repoRoot })),
    ).toBe("fwai stack=none (from --stage, over .env) no account: gateway and relay unset");
  });

  it("is the default under the chat or Focus fixture, on web and mobile", () => {
    const repoRoot = makeRepo();
    for (const key of [
      "T3CODE_FWAI_CHAT_FIXTURE",
      "T3CODE_FWAI_FOCUS_FIXTURE",
      "EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE",
      "EXPO_PUBLIC_T3CODE_FWAI_FOCUS_FIXTURE",
    ]) {
      expect(resolveFwaiDevEndpoints({ shellEnv: { [key]: "1" }, repoRoot })).toMatchObject({
        stage: "none",
        source: "fixture",
      });
    }
    expect(
      fwaiMobileDevEndpointsEnv(
        { EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE: "1", VITEST: "true" },
        "development",
        repoRoot,
      ),
    ).toMatchObject({ T3CODE_RELAY_URL: "", EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL: "" });
    // A stack someone chose still wins over the fixture.
    expect(
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_CHAT_FIXTURE: "1", T3CODE_FWAI_DEV_STAGE: "dev" },
        repoRoot,
      }),
    ).toMatchObject({ stage: "dev", source: "environment" });
  });

  it("is what test scripts get from FWAI_ACCOUNT_FREE_ENV, even under a stray gateway URL", () => {
    expect(
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_GATEWAY_URL: PROD.FWAI_GATEWAY_URL, ...FWAI_ACCOUNT_FREE_ENV },
        repoRoot: makeRepo(),
      }),
    ).toMatchObject({ stage: "none", source: "environment" });
  });
});

describe("the cloud URL", () => {
  it("comes from the stage file, or from the layer that sets the pair", () => {
    expect(
      resolveFwaiDevEndpoints({
        shellEnv: {},
        repoRoot: makeRepo({
          ".env": `${PAIR_ENV}T3CODE_FWAI_CLOUD_URL=https://cloud.root.test\n`,
        }),
      }).env,
    ).toMatchObject({
      T3CODE_FWAI_CLOUD_URL: "https://cloud.root.test",
      VITE_T3CODE_FWAI_CLOUD_URL: "https://cloud.root.test",
      EXPO_PUBLIC_T3CODE_FWAI_CLOUD_URL: "https://cloud.root.test",
    });
  });

  it("is refused anywhere it could mix with another stack", () => {
    const cloudOnly = makeRepo({ ".env": `T3CODE_FWAI_CLOUD_URL=${PROD.FWAI_CLOUD_URL}\n` });
    expect(() => resolveFwaiDevEndpoints({ shellEnv: {}, repoRoot: cloudOnly })).toThrow(
      /^\.env sets T3CODE_FWAI_CLOUD_URL without T3CODE_FWAI_GATEWAY_URL and T3CODE_RELAY_URL/,
    );
    expect(() =>
      resolveFwaiDevEndpoints({ shellEnv: {}, stage: "staging", repoRoot: cloudOnly }),
    ).toThrow(
      /^\.env sets T3CODE_FWAI_CLOUD_URL, which would mix another stack's cloud with --stage staging/,
    );
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: { T3CODE_FWAI_DEV_STAGE: "staging" },
        repoRoot: cloudOnly,
      }),
    ).toThrow(/^\.env sets T3CODE_FWAI_CLOUD_URL/);
    expect(() =>
      resolveFwaiDevEndpoints({
        shellEnv: {
          T3CODE_FWAI_GATEWAY_URL: "https://gateway.shell.test",
          T3CODE_RELAY_URL: "https://relay.shell.test",
        },
        repoRoot: makeRepo({
          ".env": `${PAIR_ENV}T3CODE_FWAI_CLOUD_URL=https://cloud.root.test\n`,
        }),
      }),
    ).toThrow(
      /^\.env sets T3CODE_FWAI_CLOUD_URL, which would mix another stack's cloud with environment's gateway and relay/,
    );
  });
});

describe("release builds", () => {
  it("still default to prod and ignore the dev stack", () => {
    const repoRoot = makeRepo();
    const env = loadRepoEnv({ baseEnv: {}, repoRoot });
    expect(env).toMatchObject({
      T3CODE_FWAI_GATEWAY_URL: PROD.FWAI_GATEWAY_URL,
      VITE_T3CODE_FWAI_GATEWAY_URL: PROD.FWAI_GATEWAY_URL,
      EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL: PROD.FWAI_GATEWAY_URL,
    });
    expect(env.T3CODE_RELAY_URL).toBeUndefined();
    expect(env.T3CODE_FWAI_DEV_STACK).toBeUndefined();
  });

  it("leave mobile preview and production builds alone", () => {
    const repoRoot = makeRepo();
    expect(fwaiMobileDevEndpointsEnv({}, undefined, repoRoot)).toEqual({});
    expect(fwaiMobileDevEndpointsEnv({}, "production", repoRoot)).toEqual({});
    expect(fwaiMobileDevEndpointsEnv({}, "preview", repoRoot)).toEqual({});
    expect(fwaiMobileDevEndpointsEnv({ VITEST: "true" }, "development", repoRoot)).toMatchObject({
      EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL: DEV.FWAI_GATEWAY_URL,
      T3CODE_RELAY_URL: DEV.FWAI_RELAY_URL,
    });
  });

  it("print the mobile dev banner only outside tests", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    fwaiMobileDevEndpointsEnv({ VITEST: "true" }, "development", makeRepo());
    expect(write).not.toHaveBeenCalled();
    fwaiMobileDevEndpointsEnv({}, "development", makeRepo());
    expect(write).toHaveBeenCalledWith(
      `[fwai] mobile dev fwai stack=dev (default) gateway=${DEV.FWAI_GATEWAY_URL} relay=${DEV.FWAI_RELAY_URL}\n`,
    );
  });
});

function makeRepo(files: Readonly<Record<string, string>> = {}) {
  const repoRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-dev-endpoints-"));
  temporaryDirectories.push(repoRoot);
  NodeFS.cpSync(STAGES_DIR, NodePath.join(repoRoot, "deploy", "stages"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    NodeFS.writeFileSync(NodePath.join(repoRoot, name), content);
  }
  return repoRoot;
}
