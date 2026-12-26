import type { ShareQuickPicks } from "@t3tools/client-runtime/sharing/share-targets";
import type { FwaiGatewayOrganizationMember } from "@t3tools/shared/fwaiGateway";
import type { ThreadShareTarget } from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const MEMBER_SUGGESTION_LIMIT = 8;

/** Names that pick the whole organization besides its own name. */
const ORGANIZATION_ALIASES = ["whole organization", "organization", "everyone"];

export interface ShareSuggestion {
  readonly target: ThreadShareTarget;
  /** The target's name as shown and typed; `target.label` is stored with the share. */
  readonly label: string;
  readonly description: string;
}

const normalize = (value: string) => value.trim().toLowerCase();

/**
 * What `/share <query>` offers: colleagues whose username starts with the query, then the projects
 * this account may share with that have a word starting with it, then the whole organization,
 * always last.
 */
export function shareSuggestions(input: {
  readonly query: string;
  readonly members: ReadonlyArray<FwaiGatewayOrganizationMember>;
  readonly picks: ShareQuickPicks;
  readonly signedInUserId: string | null;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<ShareSuggestion> {
  const { resolve = mSource } = input;
  const query = normalize(input.query);
  const members = input.members
    .filter(
      (member) =>
        member.user_id !== input.signedInUserId && member.username.toLowerCase().startsWith(query),
    )
    .slice(0, MEMBER_SUGGESTION_LIMIT)
    .map((member): ShareSuggestion => ({
      target: { kind: "account", id: member.user_id, label: member.username },
      label: member.username,
      description: resolve(member.role === "owner" ? msg("Organization owner") : msg("Colleague")),
    }));
  const projects = input.picks.projects
    .filter((project) =>
      project.label
        .toLowerCase()
        .split(/\s+/)
        .some((word) => word.startsWith(query)),
    )
    .map((project): ShareSuggestion => ({
      target: project,
      label: project.label,
      description: resolve(msg("Project")),
    }));
  const organization = input.picks.organization;
  return [
    ...members,
    ...projects,
    ...(organization === null
      ? []
      : [
          {
            // oxlint-disable-next-line t3code/no-untranslated-copy -- stored with the share
            target: { ...organization, label: "Whole organization" },
            label: resolve(msg("Whole organization")),
            description:
              input.picks.role === "owner"
                ? resolve(msg`Everyone in ${{ organization: organization.label }}`)
                : resolve(
                    msg`Everyone in ${{ organization: organization.label }}, an owner approves`,
                  ),
          },
        ]),
  ];
}

/**
 * The target a typed `/share <name>` means: a colleague by exact username, a project by exact
 * name, or the organization. Null when nothing matches.
 */
export function resolveShareTarget(input: {
  readonly name: string;
  readonly members: ReadonlyArray<FwaiGatewayOrganizationMember>;
  readonly picks: ShareQuickPicks;
  readonly signedInUserId: string | null;
  readonly resolve?: MessageResolver;
}): ThreadShareTarget | null {
  const name = normalize(input.name);
  if (name === "") return null;
  const member = input.members.find(
    (candidate) =>
      candidate.user_id !== input.signedInUserId && candidate.username.toLowerCase() === name,
  );
  if (member !== undefined) {
    return { kind: "account", id: member.user_id, label: member.username };
  }
  const project = input.picks.projects.find((candidate) => candidate.label.toLowerCase() === name);
  if (project !== undefined) return project;
  const organization = input.picks.organization;
  if (
    organization !== null &&
    (ORGANIZATION_ALIASES.includes(name) ||
      name === normalize((input.resolve ?? mSource)(msg("Whole organization"))) ||
      organization.label.toLowerCase() === name)
  ) {
    return organization;
  }
  return null;
}
