import { T, Var } from "gt-react";
import { Colleague, useSignedInUserId } from "../sharing/colleagues";

/** Names the collaborator whose message led here; the owner's own requests show nothing. */
export function FwaiApprovalRequester({ accountId }: { readonly accountId: string | undefined }) {
  const signedInUserId = useSignedInUserId();
  if (accountId === undefined || accountId === signedInUserId) return null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
      <T>
        requested by{" "}
        <Var>
          <Colleague userId={accountId} />
        </Var>
      </T>
    </span>
  );
}
