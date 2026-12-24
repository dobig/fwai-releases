import { assert, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import { fxPermissionDisposition } from "./acpSupport.ts";

// fwai: a bot asking its owner for permissions is never sent to the user, even in fx's Auto.
const request = (title: string) =>
  ({
    sessionId: "fx",
    toolCall: { toolCallId: "t", title },
    options: [],
  }) as unknown as EffectAcpSchema.RequestPermissionRequest;

it("runs the permission request tool unasked in Auto, and only on fwai's server", () => {
  const auto = ProviderAdapterRuntimePolicy.make({
    runtimeMode: "auto",
    interactionMode: "default",
    cwd: "/work",
  });
  assert.equal(
    fxPermissionDisposition(auto, request("mcp__fwai-code__fwai_code_permission_request")),
    "allow",
  );
  assert.equal(
    fxPermissionDisposition(auto, request("mcp__other__fwai_code_permission_request")),
    "ask",
  );
});
