import { useIsTeamEdition } from "../components/sharing/colleagues";
import { Badge } from "../components/ui/badge";

/** "fw ai TEAM" for an account in an organization. */
export function FwaiTeamEditionBadge({ onBackdrop }: { readonly onBackdrop: boolean }) {
  if (!useIsTeamEdition()) return null;
  return (
    <span className="flex self-center">
      <Badge size="sm" variant={onBackdrop ? "secondary" : "info"}>
        TEAM
      </Badge>
    </span>
  );
}
