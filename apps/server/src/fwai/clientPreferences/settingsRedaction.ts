import { EMPTY_FWAI_CLIENT_PREFERENCES_PUSH, type ServerSettings } from "@t3tools/contracts";

/** What `redactServerSettingsForClient` knows about the connection besides its capabilities. */
export interface FwaiSettingsClient {
  /** A collaborator's connection: the owner's pushed client preferences are not theirs. */
  readonly fwaiCollaborator?: boolean;
}

/** Settings fields a connection is sent in place of the stored ones. */
export function fwaiRedactedSettingsFields(client: FwaiSettingsClient): Partial<ServerSettings> {
  return client.fwaiCollaborator === true
    ? { fwaiClientPreferences: EMPTY_FWAI_CLIENT_PREFERENCES_PUSH }
    : {};
}
