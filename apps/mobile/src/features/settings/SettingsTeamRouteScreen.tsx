import { isNotOrganizationMemberError } from "@t3tools/client-runtime/sharing/organization-directory";
import { groupTeamStructure, type TeamMember } from "@t3tools/client-runtime/sharing/team";
import type { FwaiGatewayOrganizationMember } from "@t3tools/shared/fwaiGateway";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import {
  signedInFwaiUserId,
  useFwaiAccount,
  useOrganizationDirectory,
  useOrganizationState,
} from "../cloud/fwaiAccount";
import { ShareListRow } from "../sharing/ShareListRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

type MembersResult =
  | { readonly status: "ready"; readonly members: ReadonlyArray<FwaiGatewayOrganizationMember> }
  | { readonly status: "failed"; readonly message: string };

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/**
 * The organization, its projects and their members from the gateway directory, never emails.
 * Threads are shared from their share sheet.
 */
export function SettingsTeamRouteScreen() {
  const insets = useSafeAreaInsets();
  const directory = useOrganizationDirectory();
  const organization = useOrganizationState();
  const signedInUserId = signedInFwaiUserId(useFwaiAccount());
  const [reload, setReload] = useState(0);
  // Tagged with the load it answers, so a reload reads as loading until its answer arrives.
  const [loaded, setLoaded] = useState<{
    readonly reload: number;
    readonly result: MembersResult;
  } | null>(null);
  const members = loaded !== null && loaded.reload === reload ? loaded.result : null;
  const organizationReady = organization.status === "ready";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the gateway's members directory when the page opens or reloads
  useEffect(() => {
    if (directory === null || !organizationReady) return;
    let active = true;
    const request = reload;
    directory.listAllMembers().then(
      (list) => {
        if (active) setLoaded({ reload: request, result: { status: "ready", members: list } });
      },
      (error: unknown) => {
        if (!active) return;
        setLoaded({
          reload: request,
          result: isNotOrganizationMemberError(error)
            ? { status: "ready", members: [] }
            : { status: "failed", message: errorMessage(error, "Could not load your team.") },
        });
      },
    );
    return () => {
      active = false;
    };
  }, [directory, organizationReady, reload]);

  const refresh = () => {
    void directory?.organization.load({ force: true });
    setReload((value) => value + 1);
  };

  const body = (() => {
    if (directory === null) {
      return (
        <EmptyState
          variant="plain"
          title="Sign in to see your team"
          detail="Your team comes from your fwai account."
        />
      );
    }
    if (organization.status === "loading" || (organizationReady && members === null)) {
      return (
        <View className="items-center py-10">
          <AppActivityIndicator accessibilityLabel="Loading your team" />
        </View>
      );
    }
    if (organization.status === "none") {
      return (
        <EmptyState
          variant="plain"
          title="Not in an organization"
          detail="Your fwai account is not in an organization, so there is no team to show."
        />
      );
    }
    if (organization.status === "failed" || members?.status === "failed") {
      return (
        <EmptyState
          variant="plain"
          title="Could not load your team"
          detail={
            organization.status === "failed"
              ? organization.message
              : members?.status === "failed"
                ? members.message
                : ""
          }
          actionLabel="Try again"
          onAction={refresh}
        />
      );
    }
    if (members?.status !== "ready") return null;
    const structure = groupTeamStructure({
      response: organization.response,
      members: members.members,
      signedInUserId,
    });
    if (structure === null) return null;
    return (
      <>
        <SettingsSection title="Organization">
          <ShareListRow
            leading={{ kind: "symbol", name: "globe" }}
            label={structure.organization.name}
            detail={structure.role === "owner" ? "You are an owner" : null}
          />
        </SettingsSection>
        {structure.projects.map((project) => (
          <SettingsSection key={project.id} title={project.name}>
            {project.members.length === 0 ? (
              <ShareListRow leading={{ kind: "symbol", name: "folder" }} label="No members" />
            ) : (
              project.members.map((member, index) => (
                <MemberRow key={member.userId} member={member} separated={index > 0} />
              ))
            )}
          </SettingsSection>
        ))}
        {structure.unassigned.length > 0 ? (
          <SettingsSection title="Not in a project">
            {structure.unassigned.map((member, index) => (
              <MemberRow key={member.userId} member={member} separated={index > 0} />
            ))}
          </SettingsSection>
        ) : null}
      </>
    );
  })();

  return (
    <SettingsScreen
      title="Team"
      actions={
        directory === null
          ? undefined
          : [{ accessibilityLabel: "Refresh team", icon: "arrow.clockwise", onPress: refresh }]
      }
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {body}
      </ScrollView>
    </SettingsScreen>
  );
}

function MemberRow(props: { readonly member: TeamMember; readonly separated: boolean }) {
  const { member } = props;
  return (
    <ShareListRow
      leading={{ kind: "colleague", userId: member.userId, name: member.username }}
      label={member.username}
      detail={
        member.isOwner ? (member.isSelf ? "Owner · You" : "Owner") : member.isSelf ? "You" : null
      }
      separated={props.separated}
    />
  );
}
