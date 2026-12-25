import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RelayOrgShareRequest } from "@t3tools/contracts/relay";
import { useEffect, useEffectEvent, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { sharedByMeThreadsAtom, sharedThreads } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useColleagueName, useOrganizationDirectory } from "../cloud/fwaiAccount";
import { ShareListRow, ShareRowAction } from "../sharing/ShareListRow";
import { openThreadShareSheet } from "../sharing/threadShareSheetState";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

export function SettingsSharingRouteScreen() {
  const insets = useSafeAreaInsets();
  const signedIn = useOrganizationDirectory() !== null;
  const sharedByMe = useAtomValue(sharedByMeThreadsAtom);

  return (
    <SettingsScreen title="Sharing">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {signedIn ? <OrganizationShareRequestsSection /> : null}
        <SettingsSection
          title="Shared by me"
          footer={sharedByMe.length === 0 ? "Share a thread from its menu." : undefined}
        >
          {sharedByMe.length === 0 ? (
            <Text textRole="body" className="px-4 py-4 text-foreground-muted">
              No shared threads
            </Text>
          ) : (
            sharedByMe.map((thread) => (
              <SettingsRow
                key={`${thread.environmentId}:${thread.threadId}`}
                icon="person.2"
                label={thread.title || "Untitled thread"}
                value={
                  thread.proposedShareCount > 0
                    ? "Share proposed"
                    : `${thread.shareCount} share${thread.shareCount === 1 ? "" : "s"}`
                }
                onPress={() =>
                  openThreadShareSheet(scopeThreadRef(thread.environmentId, thread.threadId))
                }
              />
            ))
          )}
        </SettingsSection>
        {signedIn ? (
          <SettingsSection title="Organization">
            <SettingsRow icon="person.2" label="Team" target="SettingsTeam" />
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Whole-organization shares members asked for. Only org owners see this; the relay says who. */
function OrganizationShareRequestsSection() {
  const { requests } = useAtomValue(sharedThreads.orgShareRequestsValueAtom);
  const refresh = useAtomCommand(sharedThreads.refreshOrgShareRequests, { reportFailure: false });
  const decide = useAtomCommand(sharedThreads.decideOrgShareRequest, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyLoad = (result: Awaited<ReturnType<typeof refresh>>) => {
    if (result._tag === "Success") setError(null);
    else if (!isAtomCommandInterrupted(result)) {
      setError(errorMessage(squashAtomCommandFailure(result), "Could not load share requests."));
    }
  };
  const applyOnOpen = useEffectEvent(applyLoad);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the relay's pending requests when the page opens
  useEffect(() => {
    void refresh().then(applyOnOpen);
  }, [refresh]);

  const respond = async (request: RelayOrgShareRequest, decision: "approve" | "reject") => {
    setBusyId(request.id);
    const result = await decide({ requestId: request.id, decision });
    setBusyId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(errorMessage(squashAtomCommandFailure(result), "Could not record the decision."));
    }
    applyLoad(await refresh());
  };

  // Members get 403 from the relay, which reads as null: nothing for them to decide.
  if (requests === null || (requests === undefined && error === null)) return null;
  return (
    <SettingsSection
      title="Share requests"
      footer={
        requests !== undefined && requests.length === 0
          ? "When a member shares a thread with the whole organization, it waits here."
          : undefined
      }
    >
      {error !== null ? (
        <Text textRole="footnote" className="px-4 py-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {requests !== undefined && requests.length === 0 ? (
        <Text textRole="body" className="px-4 py-4 text-foreground-muted">
          No requests
        </Text>
      ) : null}
      {requests?.map((request, index) => (
        <OrgShareRequestRow
          key={request.id}
          request={request}
          separated={index > 0 || error !== null}
          disabled={busyId !== null}
          onRespond={(decision) => void respond(request, decision)}
        />
      ))}
    </SettingsSection>
  );
}

function OrgShareRequestRow(props: {
  readonly request: RelayOrgShareRequest;
  readonly separated: boolean;
  readonly disabled: boolean;
  readonly onRespond: (decision: "approve" | "reject") => void;
}) {
  const { request } = props;
  const ownerName = useColleagueName(request.ownerSub);
  const title = request.title || "Untitled thread";
  return (
    <ShareListRow
      leading={{ kind: "colleague", userId: request.ownerSub, name: ownerName }}
      label={title}
      detail={`${ownerName} · ${request.role === "viewer" ? "can view" : "can send messages"}`}
      separated={props.separated}
    >
      <ShareRowAction
        label="Reject"
        accessibilityLabel={`Reject sharing ${title} with the organization`}
        disabled={props.disabled}
        onPress={() => props.onRespond("reject")}
      />
      <ShareRowAction
        label="Approve"
        accessibilityLabel={`Approve sharing ${title} with the organization`}
        disabled={props.disabled}
        onPress={() => props.onRespond("approve")}
      />
    </ShareListRow>
  );
}
