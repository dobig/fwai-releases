import * as Schema from "effect/Schema";

import { ThreadShareId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** A gateway account's organization as introspection reported it (llm_gateway#629). */
export const AuthAccountOrganization = Schema.Struct({
  id: TrimmedNonEmptyString,
  role: Schema.Literals(["owner", "member"]),
  projectIds: Schema.Array(TrimmedNonEmptyString),
  /** The org owner allows sharing with accounts outside it (#58); absent means no. */
  allowExternalSharing: Schema.optional(Schema.Boolean),
});
export type AuthAccountOrganization = typeof AuthAccountOrganization.Type;

/** The gateway account behind a relay-brokered session. */
export const AuthAccountPrincipal = Schema.Struct({
  accountId: TrimmedNonEmptyString,
  organization: Schema.NullOr(AuthAccountOrganization),
  /** Present only for an account other than the owner, admitted by these shares (#20). */
  shareIds: Schema.optional(Schema.Array(ThreadShareId)),
});
export type AuthAccountPrincipal = typeof AuthAccountPrincipal.Type;
