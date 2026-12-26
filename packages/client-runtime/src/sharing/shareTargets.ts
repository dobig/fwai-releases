import {
  isThreadShareLinkOpen,
  type ThreadShare,
  type ThreadShareTarget,
  type ThreadShareTargetKind,
} from "@t3tools/contracts";
import type { FwaiGatewayOrganizationResponse } from "@t3tools/shared/fwaiGateway";
import { mSource, msg, type M } from "gt-i18n";

const WHOLE_ORGANIZATION = msg("Whole organization");

export type OrganizationRole = "owner" | "member";

export interface ShareQuickPicks {
  /** Projects this account may share with: every project for an org owner, their own for a member. */
  readonly projects: ReadonlyArray<ThreadShareTarget & { readonly kind: "project" }>;
  /** The whole organization. A member's share is a request an org owner approves (#20 decision 2). */
  readonly organization: (ThreadShareTarget & { readonly kind: "organization" }) | null;
  readonly role: OrganizationRole | null;
}

/** The share dialog's quick picks from `GET /v1/me/organization`. */
export function shareQuickPicks(response: FwaiGatewayOrganizationResponse | null): ShareQuickPicks {
  const organization = response?.organization ?? null;
  if (organization === null) return { projects: [], organization: null, role: null };
  const projects = response?.projects ?? [];
  return {
    projects: projects
      // `member` is absent on gateways that list only the caller's own projects.
      .filter((project) => organization.role === "owner" || project.member !== false)
      .map((project) => ({ kind: "project" as const, id: project.id, label: project.name })),
    organization: { kind: "organization", id: organization.id, label: organization.name },
    role: organization.role,
  };
}

/**
 * A member's whole-organization share grants nothing until an org owner approves it. The relay
 * decides; this only tells the dialog what to expect.
 */
export function shareWaitsForOrgOwner(
  role: OrganizationRole | null,
  kind: ThreadShareTargetKind,
): boolean {
  return kind === "organization" && role !== "owner";
}

/** A short note for a share that does not grant access yet, or null when it is active. */
export function describeShareStatus(
  share: Pick<ThreadShare, "status">,
  resolve: M = mSource,
): string | null {
  switch (share.status) {
    case "active":
      return null;
    case "proposed":
      return resolve(msg("Proposed by an agent, waiting for you"));
    case "pending_approval":
      return resolve(msg("Waiting for an organization owner"));
    case "rejected":
      return resolve(msg({ context: "a proposed share" })`Rejected`);
  }
}

function describeShareRole(
  share: Pick<ThreadShare, "role" | "requireApproval">,
  resolve: M,
): string {
  if (share.role === "viewer") return resolve(msg("Can view"));
  return share.requireApproval
    ? resolve(msg("Can send messages, you approve actions"))
    : resolve(msg("Can send messages"));
}

/** Who a share is with, as the share dialog lists it. */
export function shareTargetLabel(
  share: Pick<ThreadShare, "target" | "link">,
  resolve: M = mSource,
): string {
  switch (share.target.kind) {
    case "project":
      return resolve(msg`Project ${{ project: share.target.label }}`);
    case "organization":
      // `/share` stores this label for a picked organization, in place of the organization's name.
      return share.target.label === WHOLE_ORGANIZATION
        ? resolve(WHOLE_ORGANIZATION)
        : resolve(msg`Everyone in ${{ organization: share.target.label }}`);
    case "link":
      return share.link?.mode === "multi"
        ? resolve(msg("Invite link for anyone"))
        : resolve(msg("Invite link for one person"));
    case "account":
      return share.target.label || resolve(msg("Someone"));
  }
}

/** The second line of a share: its access, the link's state, and what it still waits for. */
export function describeShareDetail(
  share: ThreadShare,
  now: string,
  formatExpiry: (expiresAt: string) => string,
  resolve: M = mSource,
): string {
  const parts = [describeShareRole(share, resolve)];
  const link = share.link;
  if (share.target.kind === "link" && link !== undefined) {
    parts.push(
      link.closedAt !== undefined
        ? resolve(msg({ context: "an invite link that was used" })`Used`)
        : !isThreadShareLinkOpen(share, now)
          ? resolve(msg({ context: "an invite link" })`Expired`)
          : resolve(msg`Expires ${{ date: formatExpiry(link.expiresAt) }}`),
    );
  }
  if (share.viaShareId !== undefined)
    parts.push(resolve(msg({ context: "joined through an invite link" })`via link`));
  const status = describeShareStatus(share, resolve);
  if (status !== null) parts.push(status);
  return parts.join(" · ");
}
