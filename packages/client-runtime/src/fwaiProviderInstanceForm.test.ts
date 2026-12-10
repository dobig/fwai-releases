import { ProviderDriverKind, ProviderInstanceId, SecretProviderId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  acpRegistryAgentConfig,
  addableProviderDrivers,
  canRemoveProviderInstance,
  nextSecretFieldConfig,
  planProviderInstanceCreate,
  planProviderInstanceUpdate,
  providerInstanceEnabled,
  providerInstanceFields,
  providerInstanceIdError,
  removedAcpRegistryAgentId,
  reservedProviderInstanceIds,
  suggestProviderInstanceId,
} from "./fwaiProviderInstanceForm.ts";
import { providerClients } from "./providerClients.ts";

const codex = providerClients.get(ProviderDriverKind.make("codex"))!;
const acp = providerClients.get(ProviderDriverKind.make("acpRegistry"))!;

describe("fwai provider instance form", () => {
  it("offers only registered drivers the policy allows, with the registry searched instead", () => {
    const drivers = addableProviderDrivers(undefined).map((definition) => definition.driverKind);
    expect(drivers).not.toContain("acpRegistry");
    expect(drivers).not.toContain("opencode");
    expect(drivers).toContain("codex");
  });

  it("suggests a free instance id from the label, as web's wizard does", () => {
    const existing = reservedProviderInstanceIds({
      codex_work: { driver: ProviderDriverKind.make("codex") },
    });
    expect(suggestProviderInstanceId(codex, "Codex", existing)).toBe("codex_2");
    expect(suggestProviderInstanceId(codex, "Work", existing)).toBe("codex_work_2");
    expect(suggestProviderInstanceId(acp, acp.label, existing)).toBe("acpRegistry_custom");
    expect(providerInstanceIdError("codex_work", existing)).toBe(
      "An instance named 'codex_work' already exists.",
    );
    expect(providerInstanceIdError("1x", existing)).not.toBeNull();
    expect(providerInstanceIdError("codex_home", existing)).toBeNull();
  });

  it("creates an enabled instance, with Codex on its existing setup", () => {
    expect(
      planProviderInstanceCreate({
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex_work"),
        draft: { label: " Work ", config: {} },
      }),
    ).toEqual({
      operation: "create",
      instanceId: "codex_work",
      instance: {
        driver: "codex",
        enabled: true,
        displayName: "Work",
        config: { setupMode: "existing" },
      },
    });
  });

  it("keeps fields the form doesn't show when it saves an edit", () => {
    const mutation = planProviderInstanceUpdate({
      instanceId: ProviderInstanceId.make("kiro_work"),
      current: {
        driver: ProviderDriverKind.make("kiro"),
        enabled: true,
        displayName: "Old",
        accentColor: "#ff0000",
        config: { binaryPath: "/old" },
      },
      draft: { label: "", config: {} },
      enabled: false,
    });
    expect(mutation).toEqual({
      operation: "upsert",
      instanceId: "kiro_work",
      instance: { driver: "kiro", accentColor: "#ff0000", enabled: false },
    });
  });

  it("never removes a driver's default instance, and uninstalls only registry agents", () => {
    expect(canRemoveProviderInstance(undefined, codex, ProviderInstanceId.make("codex"))).toBe(
      false,
    );
    expect(canRemoveProviderInstance(undefined, codex, ProviderInstanceId.make("codex_2"))).toBe(
      true,
    );
    // The registry has no default instance, so an instance a user put at its id still removes.
    expect(canRemoveProviderInstance(undefined, acp, ProviderInstanceId.make("acpRegistry"))).toBe(
      true,
    );
    const registry = ProviderDriverKind.make("acpRegistry");
    expect(
      removedAcpRegistryAgentId({
        driver: registry,
        config: acpRegistryAgentConfig({ icon: null }, { agentId: "devin" }),
      }),
    ).toBe("devin");
    expect(
      removedAcpRegistryAgentId({ driver: registry, config: { source: "local", agentId: "x" } }),
    ).toBeNull();
  });

  it("starts fx, Kiro and Antigravity off until they are configured", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    expect(providerInstanceEnabled(undefined, antigravity)).toBe(false);
    expect(providerInstanceEnabled({ driver: antigravity, enabled: true }, antigravity)).toBe(true);
    expect(providerInstanceEnabled(undefined, ProviderDriverKind.make("codex"))).toBe(true);
  });

  it("replaces a saved secret only with typed text and removes it only when cleared", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"))!;
    const field = providerInstanceFields(antigravity, { authMethod: "gemini-api-key" }).find(
      (entry) => entry.secret,
    )!;
    const redacted = "\u2022\u2022\u2022\u2022\u2022\u2022";
    const saved = { authMethod: "gemini-api-key", [field.key]: redacted };
    const typed = nextSecretFieldConfig({ config: saved, field, saved: redacted, draft: "a" });
    expect(typed[field.key]).toBe("a");
    // Backspacing the draft to empty puts the saved marker back, which the host keeps.
    expect(nextSecretFieldConfig({ config: typed, field, saved: redacted, draft: "" })).toEqual(
      saved,
    );
    expect(
      nextSecretFieldConfig({ config: typed, field, saved: undefined, draft: "" })[field.key],
    ).toBeUndefined();
    const reference = { provider: SecretProviderId.make("vault"), reference: "gemini" };
    expect(
      nextSecretFieldConfig({ config: {}, field, saved: reference, draft: "" })[field.key],
    ).toEqual(reference);
  });
});
