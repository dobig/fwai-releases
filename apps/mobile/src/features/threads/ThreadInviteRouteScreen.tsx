import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, StackActions, useNavigation } from "@react-navigation/native";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RelayThreadInvitePreview } from "@t3tools/contracts/relay";
import { isThreadInviteToken } from "@t3tools/shared/threadInvites";
import { useEffect, useState } from "react";
import { ScrollView } from "react-native";

import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { sharedThreads } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

type InviteState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "ready"; readonly preview: RelayThreadInvitePreview };

const errorMessage = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Try again in a moment.";

function describeInvite(preview: RelayThreadInvitePreview) {
  if (preview.own) return "This is your thread.";
  const access =
    preview.role === "viewer"
      ? "You can read it."
      : preview.requireApproval
        ? "You can send messages. Commands and file changes they lead to wait for the owner."
        : "You can send messages.";
  return `${preview.ownerUsername || "Someone"} shared this thread with you. ${access} It runs on their computer, so it is unavailable while they are offline.`;
}

/** `fwai://invite/<token>`: someone's invite link (#58). */
export function ThreadInviteRouteScreen({ route }: StaticScreenProps<{ readonly token: string }>) {
  const token = route.params.token;
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const previewInvite = useAtomCommand(sharedThreads.previewInvite, { reportFailure: false });
  const acceptInvite = useAtomCommand(sharedThreads.acceptInvite, { reportFailure: false });
  const valid = isThreadInviteToken(token);
  const [state, setState] = useState<InviteState>(
    valid ? { status: "loading" } : { status: "unavailable" },
  );
  const [joining, setJoining] = useState(false);
  // The relay session attaches a moment after sign-in, so a link opened cold must wait for it.
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the invite from the relay once the account is signed in
  useEffect(() => {
    if (!valid || accountId === null) return;
    let active = true;
    void previewInvite({ token }).then((result) => {
      if (!active || isAtomCommandInterrupted(result)) return;
      if (result._tag === "Failure") {
        setState({ status: "failed", message: errorMessage(squashAtomCommandFailure(result)) });
        return;
      }
      setState(
        result.value === null
          ? { status: "unavailable" }
          : { status: "ready", preview: result.value },
      );
    });
    return () => {
      active = false;
    };
  }, [accountId, previewInvite, token, valid]);

  const join = async (preview: RelayThreadInvitePreview) => {
    setJoining(true);
    const result = await acceptInvite({
      token,
      label: preview.ownerUsername
        ? `${preview.ownerUsername}'s environment`
        : "A shared environment",
    });
    setJoining(false);
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Failure") {
      setState({ status: "failed", message: errorMessage(squashAtomCommandFailure(result)) });
      return;
    }
    if (result.value === null) {
      setState({ status: "unavailable" });
      return;
    }
    navigation.dispatch(StackActions.popToTop());
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(result.value.environmentId),
        threadId: result.value.threadId,
      },
    });
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="flex-grow justify-center"
      className="flex-1 bg-screen"
    >
      {state.status === "loading" ? (
        <EmptyState variant="plain" title="Opening the invite…" detail="" />
      ) : state.status === "unavailable" ? (
        <EmptyState
          variant="plain"
          title="This link no longer works"
          detail="Ask the person who sent it for a new one."
        />
      ) : state.status === "failed" ? (
        <EmptyState variant="plain" title="Could not open the invite" detail={state.message} />
      ) : (
        <EmptyState
          variant="plain"
          title={state.preview.title || "Untitled thread"}
          detail={describeInvite(state.preview)}
          action={
            <Button
              tone="primary"
              loading={joining}
              label={state.preview.own || state.preview.joined ? "Open thread" : "Join"}
              onPress={() => void join(state.preview)}
            />
          }
        />
      )}
    </ScrollView>
  );
}
