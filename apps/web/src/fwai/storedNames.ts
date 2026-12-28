// fwai: names that are stored in English, shown translated (dobig/fwai_code#843). Only for display:
// a rename field, a search and anything saved or sent keep the stored text.
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { type M, mSource, msg, type Msg } from "gt-react";

import type { ActiveReferenceCopyTarget } from "../lib/copyThreadReference";

const UNNAMED_THREAD = msg({ context: "title of a thread nobody has named yet" })`New thread`;

/** One a user named exactly like the server's default cannot be told apart, and reads the same. */
export function shownThreadTitle(title: string, m: M): string {
  return title === "New thread" ? m(UNNAMED_THREAD) : title;
}

/** For side chats only: the app stores this one title for each it starts. */
export function shownSideChatTitle(title: string, m: M): string {
  return title === "Side chat" ? m(msg("Side chat")) : shownThreadTitle(title, m);
}

/** What a copied reference is called: a file or folder keeps its name. */
export function shownReference(
  { kind, description }: Pick<ActiveReferenceCopyTarget, "kind" | "description">,
  m: M,
): string {
  return kind === "thread" ? shownThreadTitle(description, m) : description;
}

const OWNED_ENVIRONMENT = /^(.+)'s environment$/s;

/** The name a colleague's environment is saved under when one of its threads is opened. */
export function sharedEnvironmentName(label: string, m: M): string {
  if (label === "A colleague's environment") return m(msg("A colleague's environment"));
  if (label === "A shared environment") return m(msg("A shared environment"));
  const owner = OWNED_ENVIRONMENT.exec(label)?.[1];
  return owner === undefined ? label : m(msg`${{ owner }}'s environment`);
}

/** An environment's own name was typed by its user, so only a shared one's is translated. */
export function shownEnvironmentName(
  entry: Parameters<typeof isSharedEnvironmentEntry>[0],
  m: M,
): string {
  const { label } = entry.target;
  return isSharedEnvironmentEntry(entry) ? sharedEnvironmentName(label, m) : label;
}

const REASONING_LEVELS: ReadonlyMap<string, string | Msg> = new Map([
  ["off", msg({ context: "reasoning level" })`Off`],
  ["none", msg({ context: "reasoning level" })`None`],
  ["minimal", msg({ context: "reasoning level" })`Minimal`],
  ["low", msg({ context: "reasoning level" })`Low`],
  ["medium", msg({ context: "reasoning level" })`Medium`],
  ["high", msg({ context: "reasoning level" })`High`],
  ["xhigh", msg({ context: "reasoning level" })`Extra High`],
  ["extra high", msg({ context: "reasoning level" })`Extra High`],
  ["max", msg({ context: "reasoning level" })`Max`],
  ["default", msg({ context: "reasoning level" })`Default`],
  ["auto", msg({ context: "reasoning level" })`Auto`],
]);

const REASONING_CONTROLS: ReadonlyMap<string, string | Msg> = new Map([
  ["reasoning", msg({ context: "model option name" })`Reasoning`],
  ["effort", msg({ context: "model option name" })`Effort`],
  ["thinking", msg({ context: "model option name" })`Thinking`],
  ["thinking level", msg({ context: "model option name" })`Thinking Level`],
  ["reasoning effort", msg("Reasoning effort")],
]);

/** The translation, or the provider's own spelling where the English is shown. */
function translated(label: string, known: ReadonlyMap<string, string | Msg>, m: M): string {
  const message = known.get(label.trim().toLowerCase());
  if (message === undefined) return label;
  const shown = m(message);
  return shown === mSource(message) ? label : shown;
}

const SPEEDS: ReadonlyMap<string, string | Msg> = new Map([
  ["standard", msg({ context: "response speed" })`Standard`],
  ["fast", msg({ context: "response speed" })`Fast`],
  ["ultrafast", msg({ context: "response speed" })`Ultrafast`],
]);

/** Apart from `withReasoningNames`: the app tells speeds apart by their English label. */
export function shownOptionName(
  descriptor: Pick<ProviderOptionDescriptor, "id">,
  label: string,
  m: M,
): string {
  return descriptor.id === "serviceTier" ? translated(label, SPEEDS, m) : label;
}

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

/** `shownOptionName` for a list that has only the option at hand. */
export function optionNamer(descriptors: ReadonlyArray<SelectDescriptor>, m: M) {
  const speeds = new Set(
    descriptors.flatMap((descriptor) =>
      descriptor.id === "serviceTier" ? descriptor.options : [],
    ),
  );
  return (option: SelectDescriptor["options"][number]): string =>
    speeds.has(option) ? translated(option.label, SPEEDS, m) : option.label;
}

/** The trigger's summary, such as "Low Fast", with its speed translated. */
export function withSpeedName(
  { label, speedLabel }: { readonly label: string; readonly speedLabel: string | null },
  m: M,
): string {
  const speed = speedLabel ?? label;
  const start = label.lastIndexOf(speed);
  if (start < 0) return label;
  return label.slice(0, start) + translated(speed, SPEEDS, m) + label.slice(start + speed.length);
}

/** A level's label as a provider writes it, or its bare id. */
export function reasoningLevelName(label: string, m: M): string {
  return translated(label, REASONING_LEVELS, m);
}

/** Only labels change, so what a pick writes is the same. */
export function withReasoningNames(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  m: M,
): ReadonlyArray<ProviderOptionDescriptor> {
  return descriptors.map((descriptor) => {
    if (!isReasoningControl(descriptor)) return descriptor;
    const label = translated(descriptor.label, REASONING_CONTROLS, m);
    if (descriptor.type === "boolean") return { ...descriptor, label };
    const options = descriptor.options.map((option) => ({
      ...option,
      label: reasoningLevelName(option.label, m),
    }));
    return { ...descriptor, label, options };
  });
}
