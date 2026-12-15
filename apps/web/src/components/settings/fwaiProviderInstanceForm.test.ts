// fwai: mobile adds and edits provider instances through client-runtime's copy of this form's
// logic, so an upstream change here that it misses fails this test at sync.
import {
  nextProviderInstanceConfig,
  providerInstanceFields,
} from "@t3tools/client-runtime/fwai-provider-instance-form";
import { describe, expect, it } from "vite-plus/test";

import { mSource } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { providerClients } from "./providerDriverMeta";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
} from "./ProviderSettingsForm";

// Tags every translated string, so a field text web translates and the copy leaves as plain
// English (or the reverse) differs.
const tagged = ((message: Parameters<MessageResolver>[0]) =>
  `tr:${mSource(message)}`) as MessageResolver;

const CONFIGS: ReadonlyArray<Record<string, unknown>> = [
  {},
  { source: "local", commandPath: "dsh" },
  { authMethod: "gemini-api-key" },
  { authMethod: "agent-platform", gcpProject: "p" },
];

describe("client-runtime provider instance form", () => {
  it("derives the same fields as web's provider settings form for every registered driver", () => {
    for (const definition of providerClients.definitions) {
      for (const config of CONFIGS) {
        const web = deriveProviderSettingsFields(definition, config, tagged).map((field) => ({
          key: field.key,
          control: field.control,
          label: field.label,
          description: field.description,
          placeholder: field.placeholder,
          clearWhenEmpty: field.clearWhenEmpty,
          secret: Boolean(field.secret || field.acceptsSecretReference),
          defaultBooleanValue: field.defaultBooleanValue,
          options: field.options,
        }));
        const shared = providerInstanceFields(definition, config, tagged).map((field) => ({
          key: field.key,
          control: field.control,
          label: field.label,
          description: field.description,
          placeholder: field.placeholder,
          clearWhenEmpty: field.clearWhenEmpty,
          secret: Boolean(field.secret),
          defaultBooleanValue: field.defaultBooleanValue,
          options: field.options,
        }));
        expect(shared, `${definition.driverKind} ${JSON.stringify(config)}`).toEqual(web);
      }
    }
  });

  it("changes a config field the way web's form does", () => {
    for (const definition of providerClients.definitions) {
      const webFields = deriveProviderSettingsFields(definition, {});
      for (const field of providerInstanceFields(definition, {})) {
        const webField = webFields.find((entry) => entry.key === field.key)!;
        const base = { other: 1, [field.key]: "old" };
        const values: ReadonlyArray<string | boolean> =
          field.control === "switch" ? [true, false] : ["", "  ", "value", "300000"];
        for (const value of values) {
          expect(nextProviderInstanceConfig(base, field, value)).toEqual(
            nextProviderConfigWithFieldValue(base, webField, value) ?? {},
          );
        }
      }
    }
  });
});
