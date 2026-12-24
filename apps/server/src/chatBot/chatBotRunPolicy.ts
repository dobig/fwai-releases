import { isRuntimeModeAbove, type RuntimeMode, type ThreadToolOverrides } from "@t3tools/contracts";

// fwai: what a group request's side chat gets on every dispatch (the permissions design §5,
// §6a.10), and which changes to a bot's permissions stop its open requests. Pure.

/**
 * The side chat's switches: each of the owner's MCP servers the bot was not granted is off; a
 * granted one follows the bound thread's switch again (none when it has none), so a server
 * granted back after a revoke is on again. Undefined when nothing changes.
 */
export const topicToolOverrides = (
  current: ThreadToolOverrides | undefined,
  bound: ThreadToolOverrides | undefined,
  serverNames: ReadonlyArray<string>,
  granted: ReadonlySet<string>,
): ThreadToolOverrides | undefined => {
  const servers: Record<string, boolean> = { ...current?.mcpServers };
  let changed = false;
  for (const name of serverNames) {
    const wanted = granted.has(name) ? bound?.mcpServers?.[name] : false;
    if (servers[name] === wanted) continue;
    if (wanted === undefined) delete servers[name];
    else servers[name] = wanted;
    changed = true;
  }
  return changed ? { ...current, mcpServers: servers } : undefined;
};

/** What decides the side chat's session: its mode and the MCP servers it may use. */
export interface SessionPermissions {
  readonly runtimeMode: RuntimeMode | null;
  readonly mcpServers: ReadonlySet<string>;
}

const narrowsMode = (before: RuntimeMode | null, after: RuntimeMode | null) => {
  if (before === after) return false;
  if (after === null) return before === "full-access";
  if (before === null) return after !== "full-access";
  return isRuntimeModeAbove(before, after);
};

/**
 * A session takes its mode and MCP servers when it starts, so narrowing either stops the bot's
 * open requests rather than letting them run on with the old ones; nothing is run again.
 */
export const sessionNarrowed = (before: SessionPermissions, after: SessionPermissions) =>
  narrowsMode(before.runtimeMode, after.runtimeMode) ||
  [...before.mcpServers].some((name) => !after.mcpServers.has(name));
