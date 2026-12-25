import { useGT } from "gt-react-native";

import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";
import { useFwaiChatCompose } from "../../../fwai/chat/useFwaiChatCompose"; // fwai: chat

export function useWorkspaceCompose() {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  const chatCompose = useFwaiChatCompose(); // fwai: chat
  if (chatCompose !== null) return chatCompose; // fwai: chat
  if (!workspace) return null;
  return { label: gt`New chat`, onPress: startNewTask } as const;
}
