// fwai: list and change this environment's shortcuts the way the settings page does.
import {
  type FwaiKeybinding,
  type FwaiKeybindingsInput,
  KeybindingCommand,
  type KeybindingRule,
  type KeybindingsConfigError,
  type KeybindingWhenNode,
  OrchestratorMcpFailure,
  type ResolvedKeybindingRule,
  STATIC_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";
import { DEFAULT_KEYBINDINGS, parseKeybindingWhenExpression } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Keybindings from "../../../keybindings.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: KeybindingsConfigError) => invalid(error.detail);

const decodeCommand = Schema.decodeUnknownEffect(KeybindingCommand);
const decodeRule = Schema.decodeEffect(Keybindings.ResolvedKeybindingFromConfig);
const encodeRule = Schema.encodeEffect(Keybindings.ResolvedKeybindingFromConfig);

const ruleOf = (command: KeybindingCommand, key: string, when: string | undefined) =>
  when === undefined ? { command, key } : { command, key, when };

/** A rule in the server's own spelling (`meta+k`, `a && b`), so spellings of one shortcut match. */
const canonical = (rule: KeybindingRule) =>
  decodeRule(rule).pipe(
    Effect.flatMap(encodeRule),
    Effect.mapError(() =>
      invalid(
        `\`${rule.key}\`${rule.when === undefined ? "" : ` with \`${rule.when}\``} is not a valid shortcut.`,
      ),
    ),
  );

const identity = (rule: KeybindingRule) =>
  JSON.stringify([rule.command, rule.key, rule.when ?? null]);

let defaultIdentities: ReadonlySet<string> | undefined;
const defaults = Effect.suspend(() =>
  defaultIdentities !== undefined
    ? Effect.succeed(defaultIdentities)
    : Effect.forEach(DEFAULT_KEYBINDINGS, (rule) => Effect.option(canonical(rule))).pipe(
        Effect.map(
          (rules) =>
            (defaultIdentities = new Set(
              rules.flatMap((rule) => (rule._tag === "Some" ? [identity(rule.value)] : [])),
            )),
        ),
      ),
);

/** Bindings as rules; one this build cannot spell back is left out. */
const rulesOf = (resolved: ReadonlyArray<ResolvedKeybindingRule>) =>
  Effect.forEach(resolved, (binding) => Effect.option(encodeRule(binding))).pipe(
    Effect.map((rules) => rules.flatMap((rule) => (rule._tag === "Some" ? [rule.value] : []))),
  );

/** A condition as the settings page writes it: `!terminalFocus`, `a && b`. */
const whenText = (node: KeybindingWhenNode): string => {
  const inner = (child: KeybindingWhenNode) =>
    child.type === "identifier" || child.type === "not" ? whenText(child) : `(${whenText(child)})`;
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${inner(node.node)}`;
    case "and":
      return `${inner(node.left)} && ${inner(node.right)}`;
    case "or":
      return `${inner(node.left)} || ${inner(node.right)}`;
  }
};

const readableWhen = (when: string) => {
  const ast = parseKeybindingWhenExpression(when);
  return ast === null ? when : whenText(ast);
};

const shown = Effect.fn("FwaiKeybindings.shown")(function* (rules: ReadonlyArray<KeybindingRule>) {
  const known = yield* defaults;
  return rules.map((rule): FwaiKeybinding => ({
    command: rule.command,
    key: rule.key,
    ...(rule.when === undefined ? {} : { when: readableWhen(rule.when) }),
    source: known.has(identity(rule)) ? "default" : "custom",
  }));
});

const snapshotRules = Effect.gen(function* () {
  const state = yield* (yield* Keybindings.Keybindings).getSnapshot.pipe(Effect.mapError(refused));
  return { state, rules: yield* rulesOf(state.keybindings) };
});

const commandBindings = Effect.fn("FwaiKeybindings.commandBindings")(function* (
  state: Keybindings.KeybindingsConfigState,
  command: KeybindingCommand,
) {
  const rules = yield* rulesOf(state.keybindings);
  return { bindings: yield* shown(rules.filter((rule) => rule.command === command)) };
});

/**
 * The command's binding `key` (under `when`, if given) names, as the server spells it. Without
 * `when`, the key alone must pick one binding.
 */
const existingBinding = Effect.fn("FwaiKeybindings.existingBinding")(function* (
  command: KeybindingCommand,
  key: string,
  when: string | undefined,
) {
  const target = yield* canonical(ruleOf(command, key, when));
  const { rules } = yield* snapshotRules;
  const matches = rules.filter(
    (rule) =>
      rule.command === command &&
      rule.key === target.key &&
      (when === undefined || rule.when === target.when),
  );
  if (matches.length === 0) {
    return yield* invalid(`${command} has no \`${key}\` shortcut; \`list\` shows its bindings.`);
  }
  if (matches.length > 1) {
    return yield* invalid(`${command} has \`${key}\` under several conditions; give its \`when\`.`);
  }
  return matches[0]!;
});

/** `set`, `remove` or `reset` one command's shortcuts; returns that command's bindings. */
export const change = Effect.fn("FwaiKeybindings.change")(function* (input: FwaiKeybindingsInput) {
  const keybindings = yield* Keybindings.Keybindings;
  if (input.command === undefined) return yield* invalid(`\`${input.action}\` needs \`command\`.`);
  const command = yield* decodeCommand(input.command).pipe(
    Effect.mapError(() =>
      invalid(`\`${input.command}\` is not a command; \`list\` shows the commands.`),
    ),
  );
  if (input.action === "reset") {
    const snapshot = yield* snapshotRules;
    let state = snapshot.state;
    const rules = snapshot.rules;
    for (const rule of rules.filter((candidate) => candidate.command === command)) {
      state = yield* keybindings.removeKeybindingRule(rule).pipe(Effect.mapError(refused));
    }
    return yield* commandBindings(state, command);
  }
  const { key, when } = input;
  if (key === undefined) return yield* invalid(`\`${input.action}\` needs \`key\`.`);
  if (input.action === "set") {
    yield* canonical(ruleOf(command, key, when));
    const replace =
      input.replace === undefined
        ? undefined
        : yield* existingBinding(command, input.replace.key, input.replace.when);
    const state = yield* keybindings
      .upsertKeybindingRule({
        ...ruleOf(command, key, when),
        ...(replace === undefined ? {} : { replace }),
      })
      .pipe(Effect.mapError(refused));
    return yield* commandBindings(state, command);
  }
  const target = yield* existingBinding(command, key, when);
  if (target.when === "false") {
    return yield* invalid(`${command}'s \`${key}\` is already off; \`reset\` turns it back on.`);
  }
  // A default goes off in place, as the settings page does: removing it from keybindings.json would
  // let the next start, or removing the command's other default, bring it back.
  const state = (yield* defaults).has(identity(target))
    ? yield* keybindings
        .upsertKeybindingRule({ command, key: target.key, when: "false", replace: target })
        .pipe(Effect.mapError(refused))
    : yield* keybindings.removeKeybindingRule(target).pipe(Effect.mapError(refused));
  return yield* commandBindings(state, command);
});

/** Every binding with its source, the commands with none, and any keybindings.json issues. */
export const list = Effect.fn("FwaiKeybindings.list")(function* () {
  const { state, rules } = yield* snapshotRules;
  const bound = new Set<string>(rules.map((rule) => rule.command));
  return {
    bindings: yield* shown(rules),
    unbound: STATIC_KEYBINDING_COMMANDS.filter((command) => !bound.has(command)),
    ...(state.issues.length === 0 ? {} : { issues: state.issues }),
  };
});
