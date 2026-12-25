import { ENVIRONMENT_NAME_MAX_LENGTH, type ServerConfig } from "@t3tools/contracts";

/** Why an environment cannot be renamed from this device right now. */
export type EnvironmentRenameBlock = "disconnected" | "outdated" | "readOnly";

/** Same rules as web's RenameEnvironmentDialog: the server owns the name, so it must take the write. */
export function environmentRenameState(input: {
  readonly connected: boolean;
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
  readonly canWriteSettings: boolean;
  /** The name the server reports, which every device shows. */
  readonly label: string;
  readonly name: string;
  readonly saving: boolean;
}): { readonly block: EnvironmentRenameBlock | null; readonly canSave: boolean } {
  const block: EnvironmentRenameBlock | null =
    !input.connected || input.serverConfig === null
      ? "disconnected"
      : input.serverConfig.environment.capabilities.environmentName !== true
        ? "outdated"
        : !input.canWriteSettings
          ? "readOnly"
          : null;
  const trimmed = input.name.trim();
  return {
    block,
    canSave:
      !input.saving &&
      block === null &&
      trimmed !== input.label &&
      trimmed.length <= ENVIRONMENT_NAME_MAX_LENGTH,
  };
}
