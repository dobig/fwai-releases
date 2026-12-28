import { EnvironmentId, type ProviderOptionDescriptor } from "@t3tools/contracts";
import { buildProviderOptionSelectionsFromDescriptors } from "@t3tools/shared/model";
import { type M, mSource } from "gt-react";
import { expect, it } from "vite-plus/test";

import {
  shownEnvironmentName,
  shownOptionName,
  shownReference,
  withReasoningNames,
  withSpeedName,
} from "./storedNames";

const translate = ((message: Parameters<M>[0]) => `«${mSource(message)}»`) as M;

it("translates the name of a colleague's environment, never one the user typed", () => {
  const environmentId = EnvironmentId.make("env");
  const entry = (label: string, shared: boolean) =>
    ({ target: { _tag: "RelayConnectionTarget", environmentId, label, shared } }) as never;
  expect(shownEnvironmentName(entry("Ada's environment", true), translate)).toBe(
    "«Ada's environment»",
  );
  expect(shownEnvironmentName(entry("Ada's environment", false), translate)).toBe(
    "Ada's environment",
  );
  expect(shownEnvironmentName(entry("Ada's laptop", true), translate)).toBe("Ada's laptop");
});

it("names the reasoning levels it knows and leaves what is saved as it was", () => {
  const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "ultracode", label: "Ultracode" },
        { id: "default", label: "Default" },
        { id: "auto", label: "Auto" },
      ],
      currentValue: "low",
    },
    {
      id: "agent",
      label: "Agent",
      type: "select",
      options: [{ id: "low", label: "Low" }],
      currentValue: "low",
    },
  ];
  const named = withReasoningNames(descriptors, translate);
  expect(named.map(({ label }) => label)).toEqual(["«Reasoning»", "Agent"]);
  expect(named.map((entry) => "options" in entry && entry.options.map((o) => o.label))).toEqual([
    ["«Low»", "Ultracode", "«Default»", "«Auto»"],
    ["Low"],
  ]);
  expect(buildProviderOptionSelectionsFromDescriptors(named)).toEqual(
    buildProviderOptionSelectionsFromDescriptors(descriptors),
  );
  const controls = ["Thinking Level", "Reasoning effort", "reasoning effort"].map((label) => ({
    ...descriptors[0]!,
    label,
  }));
  expect(withReasoningNames(controls, translate).map(({ label }) => label)).toEqual([
    "«Thinking Level»",
    "«Reasoning effort»",
    "«Reasoning effort»",
  ]);
  for (const list of [descriptors, controls]) {
    expect(withReasoningNames(list, mSource)).toEqual(list);
  }
});

it("translates the default title of a copied thread, not a file named like it", () => {
  const description = "New thread";
  expect(shownReference({ kind: "thread", description }, translate)).toBe("«New thread»");
  expect(shownReference({ kind: "file", description }, translate)).toBe("New thread");
});

it("translates a speed where it is shown, and nothing in English", () => {
  const tier = { id: "serviceTier" };
  expect(shownOptionName(tier, "Fast", translate)).toBe("«Fast»");
  expect(shownOptionName(tier, "Flex", translate)).toBe("Flex");
  expect(shownOptionName({ id: "cyberAccessProgram" }, "Standard", translate)).toBe("Standard");
  expect(shownOptionName(tier, "Fast", mSource)).toBe("Fast");
  const low = { label: "«Low» Fast · 1M", speedLabel: "Fast" };
  expect(withSpeedName(low, translate)).toBe("«Low» «Fast» · 1M");
  expect(withSpeedName({ label: "Standard", speedLabel: null }, translate)).toBe("«Standard»");
  expect(withSpeedName({ label: "Low", speedLabel: null }, translate)).toBe("Low");
  expect(withSpeedName({ label: "Low", speedLabel: "Fast" }, translate)).toBe("Low");
});
