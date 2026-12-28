// fwai: which computer general mode opens a new chat on when there is no project (dobig/fwai_code#840).
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId } from "@t3tools/contracts";

import type { EnvironmentPresentation } from "../../state/environments";

type Computer = Pick<
  EnvironmentPresentation,
  "environmentId" | "entry" | "connection" | "serverConfig"
>;

const holdsChats = ({ connection, serverConfig }: Computer) =>
  availableScratchWorkspaceRoot(connection.phase, serverConfig) !== null;

const mayStillConnect = ({ connection, serverConfig }: Computer) =>
  connection.phase === "available" ||
  connection.phase === "connecting" ||
  (connection.phase === "connected" && serverConfig === null);

/**
 * This app's own computer first, then any other the user owns: a shared one refuses its
 * collaborators. "wait" while a better or first answer may still come, which ends once `waited`.
 */
export function newChatComputer(input: {
  readonly computers: ReadonlyArray<Computer>;
  readonly primaryId: EnvironmentId | null;
  readonly failed: ReadonlySet<EnvironmentId>;
  readonly waited: boolean;
}): { readonly open: EnvironmentId } | "wait" | "none" {
  const own = input.computers.filter(
    (computer) =>
      !isSharedEnvironmentEntry(computer.entry) && !input.failed.has(computer.environmentId),
  );
  const primary = own.find((computer) => computer.environmentId === input.primaryId);
  if (primary && !holdsChats(primary) && mayStillConnect(primary) && !input.waited) return "wait";
  const ready = primary && holdsChats(primary) ? primary : own.find(holdsChats);
  if (ready) return { open: ready.environmentId };
  return !input.waited && own.some(mayStillConnect) ? "wait" : "none";
}
