import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { VoiceRelay } from "@t3tools/shared/voice/config";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

/** Where the relay serves voice to signed-in accounts (`infra/relay/src/voice/VoiceProxy.ts`). */
const CLIENT_VOICE_PATH = "/v1/voice";

// oxlint-disable-next-line effecttsgo/extends-native-error -- voice mode runs on plain promises.
export class VoiceSignedOut extends Error {
  constructor() {
    super("先登录 fwai 账号");
  }
}

function relayBase(): string | null {
  const url = resolveCloudPublicConfig().relay.url;
  return url ? `${url.replace(/\/+$/, "")}${CLIENT_VOICE_PATH}` : null;
}

/** A DPoP access token and a proof for exactly this call, as the relay wants them. */
async function authorize(method: string, url: string): Promise<Record<string, string>> {
  const session = appAtomRegistry.get(managedRelaySessionAtom);
  if (session === null) throw new VoiceSignedOut();
  return runtime.runPromise(
    Effect.gen(function* () {
      const clerkToken = yield* session.readClerkToken();
      // oxlint-disable-next-line effecttsgo/global-error-in-effect-failure -- rethrown to promise callers.
      if (clerkToken === null) return yield* Effect.fail(new VoiceSignedOut());
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const authorization = yield* relay.authorizeVoice({
        clerkToken,
        method: method === "POST" ? "POST" : "GET",
        url,
      });
      return { Authorization: `DPoP ${authorization.accessToken}`, DPoP: authorization.proof };
    }),
  );
}

export function voiceRelay(): VoiceRelay | null {
  const base = relayBase();
  return base === null ? null : { base, authorize };
}

export interface VoiceOffer {
  /** `null` when the relay could not be asked. */
  readonly offered: boolean | null;
  /** Why not, in words for the tab. */
  readonly problem: string | null;
}

/** Does the relay offer voice to this account? */
export async function probeVoice(): Promise<VoiceOffer> {
  const relay = voiceRelay();
  if (relay === null) return { offered: false, problem: "这个版本没有配置 fwai Connect" };
  if (appAtomRegistry.get(managedRelaySessionAtom) === null)
    return { offered: false, problem: "先登录 fwai 账号" };
  try {
    const response = await fetch(relay.base, { headers: await relay.authorize("GET", relay.base) });
    if (response.status === 204) return { offered: true, problem: null };
    if (response.status === 404) return { offered: false, problem: "服务器还没开通语音" };
    return { offered: false, problem: `语音服务拒绝了（${response.status}）` };
  } catch (error) {
    return {
      offered: null,
      problem: `连不上语音服务：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
