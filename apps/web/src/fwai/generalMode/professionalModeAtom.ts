// fwai: professional mode for atoms. `state/server` cannot import the settings hooks, which import
// it, so the settings store writes each change here.
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";

/** The user's mode, or null until the saved settings have loaded. */
export const savedModeAtom = Atom.make<boolean | null>(null).pipe(Atom.keepAlive);

export const professionalModeAtom = Atom.make(
  (get) => get(savedModeAtom) ?? DEFAULT_CLIENT_SETTINGS.fwaiProfessionalMode,
).pipe(Atom.keepAlive);

/** Shortcuts to what general mode takes off the screen. Settings still lists them. */
const HIDDEN_COMMANDS: ReadonlySet<KeybindingCommand> = new Set<KeybindingCommand>([
  "diff.toggle",
  "terminal.toggle",
  "terminal.new",
  "terminal.split",
  "terminal.splitVertical",
  "threadPanel.toggle",
  "usage.open",
  "composer.workspace",
  "composer.branch",
  "composer.previousWorktree",
]);

export function generalModeKeybindings(
  source: Atom.Atom<ResolvedKeybindingsConfig>,
): Atom.Atom<ResolvedKeybindingsConfig> {
  return Atom.make((get) => {
    const keybindings = get(source);
    return get(professionalModeAtom)
      ? keybindings
      : keybindings.filter((binding) => !HIDDEN_COMMANDS.has(binding.command));
  });
}
