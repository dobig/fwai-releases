// fwai: self-protection (the permissions design §6a item 6). Only ⏻ calls on what the caller's own
// run depends on are guarded: cutting off its provider is refused; the server, its cloud
// environment, its desktop host, its Connect link and account link take a card in every mode.
// Other ⏻ calls follow their own row. Pure; the gate (modeGate.ts) supplies the facts.

/** Facts about the caller the arguments are compared with. */
export interface SelfProtectionCaller {
  /** The provider instance the calling run uses; none for an MCP client with no thread. */
  readonly providerInstanceId?: string | undefined;
  /** This environment's id. */
  readonly environmentId: string;
  /** This server is a cloud environment. */
  readonly cloudEnvironment: boolean;
}

export type SelfProtection =
  | { readonly kind: "refuse"; readonly cutsOff: string }
  | { readonly kind: "confirm" };

// Compared before the tool's schema decodes (and trims) its arguments, so trimmed here too.
const trimmed = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const action = (args: Readonly<Record<string, unknown>>) => trimmed(args.action);

const fields = (args: Readonly<Record<string, unknown>>) =>
  typeof args.fields === "object" && args.fields !== null && !Array.isArray(args.fields)
    ? (args.fields as Record<string, unknown>)
    : {};

/** Actions on a provider instance that stop it running for the run that uses it. */
const providerCutoff = (name: string, args: Readonly<Record<string, unknown>>) => {
  switch (name) {
    case "fwai_provider_update":
      return (
        action(args) === "remove" ||
        action(args) === "acp_disable_provider" ||
        // Closes the instance's live sessions before it points the agent elsewhere.
        action(args) === "acp_set_provider" ||
        (action(args) === "update" && fields(args).enabled === false)
      );
    case "fwai_provider_install":
      return action(args) === "uninstall";
    case "fwai_provider_auth":
      return action(args) === "sign_out";
    default:
      return false;
  }
};

const ALWAYS_CONFIRMED: Readonly<Record<string, ReadonlySet<string>>> = {
  fwai_server_update: new Set(["update"]),
  fwai_storage: new Set(["reclaim_database"]),
  fwai_desktop_app: new Set(["update_install"]),
  fwai_connect: new Set(["disconnect"]),
  // Any of these may relaunch the desktop host the server runs in; only its answer says so.
  fwai_desktop: new Set([
    "set_exposure",
    "set_tailscale_serve",
    "set_local_environment",
    "set_wsl_backend",
    "set_wsl_distro",
    "set_wsl_only",
  ]),
};

/** How the call is guarded because it would cut off its caller; `undefined` when it is not. */
export const selfProtection = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  caller: SelfProtectionCaller,
): SelfProtection | undefined => {
  const verb = action(args);
  if (
    caller.providerInstanceId !== undefined &&
    trimmed(args.instanceId) === caller.providerInstanceId.trim() &&
    providerCutoff(name, args)
  ) {
    return { kind: "refuse", cutsOff: "the provider this run uses" };
  }
  if (verb !== undefined && ALWAYS_CONFIRMED[name]?.has(verb) === true) return { kind: "confirm" };
  if (
    name === "fwai_cloud_environment" &&
    caller.cloudEnvironment &&
    (verb === "turn_off" || verb === "retry")
  ) {
    return { kind: "confirm" };
  }
  const environmentId = trimmed(args.environmentId);
  if (
    name === "fwai_account_environments" &&
    verb === "unlink" &&
    (environmentId === undefined || environmentId === caller.environmentId.trim())
  ) {
    return { kind: "confirm" };
  }
  return undefined;
};

/** What the agent is told when the call would cut off its own run. */
export const selfCutoffText = (tool: string, cutsOff: string) =>
  `${tool} would cut off ${cutsOff}, which ends this run, so it is never done from here. It was not done. If it is needed, ask the user to do it themselves.`;
