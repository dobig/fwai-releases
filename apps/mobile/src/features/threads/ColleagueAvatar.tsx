import {
  colleagueAvatarColor,
  colleagueInitial,
  resolveMessageAuthorId,
} from "@t3tools/client-runtime/sharing/colleagues";
import type { EnvironmentId } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useSharedEnvironmentOwner } from "../../state/sharing";
import { signedInFwaiUserId, useColleagueName, useFwaiAccount } from "../cloud/fwaiAccount";

export function ColleagueAvatar(props: { readonly userId: string; readonly name: string }) {
  return (
    <View
      accessible={false}
      className="h-5 w-5 items-center justify-center rounded-full"
      style={{ backgroundColor: colleagueAvatarColor(props.userId) }}
    >
      <Text className="font-t3-medium text-3xs text-white">{colleagueInitial(props.name)}</Text>
    </View>
  );
}

/** Who sent a user message, when it was not this account. */
export function MessageAuthor(props: {
  readonly environmentId: EnvironmentId;
  readonly authorAccountId: string | undefined;
}) {
  const signedInUserId = signedInFwaiUserId(useFwaiAccount());
  const sharedOwnerId = useSharedEnvironmentOwner(props.environmentId);
  const authorId = resolveMessageAuthorId({
    authorAccountId: props.authorAccountId,
    sharedOwnerId,
    signedInUserId,
  });
  if (authorId === null) return null;
  return <MessageAuthorName userId={authorId} />;
}

function MessageAuthorName(props: { readonly userId: string }) {
  const name = useColleagueName(props.userId);
  return (
    <View className="mb-1 flex-row items-center gap-1.5 pr-1">
      <ColleagueAvatar userId={props.userId} name={name} />
      <Text className="font-t3-medium text-2xs text-foreground-muted" numberOfLines={1}>
        {name}
      </Text>
    </View>
  );
}
