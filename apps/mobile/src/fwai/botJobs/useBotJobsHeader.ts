// fwai: the bar of fwai Bot's window: its jobs in place of the terminal and of git, which have no
// use there.
import { useNavigation } from "@react-navigation/native";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Keyboard } from "react-native";

import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import { useNoteWorkbenchButton } from "../guides/tourSpots";
import { useIsBotJobsWindow } from "./botJobsState";

const isSideChats = ({ id }: { readonly id: string }) => id === "thread-side-chats";

export function useBotJobsHeader(
  environmentId: EnvironmentId,
  header: {
    readonly gitControls: { readonly threadId: string };
    readonly activityMenu?: AppBarMenu | null;
    readonly hasThreadCwd: boolean;
    readonly ownerTools: boolean;
  },
) {
  const gt = useGT();
  const navigation = useNavigation();
  const threadId = ThreadId.make(String(header.gitControls.threadId));
  const inWindow = useIsBotJobsWindow({ environmentId, threadId });
  useNoteWorkbenchButton(inWindow, {
    files: header.ownerTools && header.hasThreadCwd,
    menu: header.activityMenu?.items.some(isSideChats) === true,
  });
  if (!inWindow) return null;
  const action: AppBarAction = {
    accessibilityLabel: gt`Workbench`,
    icon: "checklist",
    separateBackground: false,
    onPress: () => {
      Keyboard.dismiss();
      navigation.navigate("BotJobs", { environmentId, threadId });
    },
  };
  return {
    action,
    /** Side chats, which have no other way in. What runs in the background here is the jobs'. */
    menus: (activity: AppBarMenu | null | undefined): ReadonlyArray<AppBarMenu> => {
      const items = activity?.items.filter(isSideChats) ?? [];
      return activity && items.length > 0 ? [{ ...activity, items }] : [];
    },
  };
}
