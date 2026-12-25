import { useAtomValue } from "@effect/atom-react";
import { requestsAwaitingDecision } from "@t3tools/client-runtime/sharing/personal-agent";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { personalAgent } from "../../state/personalAgent";
import { signedInFwaiUserId, useFwaiAccount } from "../cloud/fwaiAccount";
import { useOpenPersonalAgent, usePersonalAgentToggle } from "./personalAgentActions";

/** The signed-in person's own agent, above their threads, with a quick on/off switch. */
export function PersonalAgentHomeRow(props: { readonly pane: "screen" | "sidebar" }) {
  const signedIn = signedInFwaiUserId(useFwaiAccount()) !== null;
  const state = useAtomValue(personalAgent.stateValueAtom);
  const open = useOpenPersonalAgent();
  const toggle = usePersonalAgentToggle();
  if (!signedIn) return null;
  const sidebar = props.pane === "sidebar";
  const on = state.agent !== null;
  const waiting = requestsAwaitingDecision(state.inbox).length;
  return (
    <View className={cn("flex-row items-center gap-3", sidebar ? "rounded-xl pr-3" : "pr-5")}>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[
          "Personal agent",
          on ? null : "Off",
          waiting > 0 ? `${waiting} waiting for you` : null,
        ]
          .filter(Boolean)
          .join(", ")}
        className={cn(
          "min-w-0 flex-1 flex-row items-center gap-3",
          sidebar ? "rounded-xl py-2 pl-3" : "py-2.5 pl-5",
        )}
        onPress={open}
      >
        <SymbolView name="robot" size={20} tintColorClassName="accent-icon" type="monochrome" />
        <View className="min-w-0 flex-1">
          <Text
            className={cn(
              "font-t3-medium text-base",
              sidebar ? "text-drawer-foreground" : "text-foreground",
            )}
            numberOfLines={1}
          >
            Personal agent
          </Text>
          {on ? null : (
            <Text
              className={cn(
                "text-xs",
                sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
              )}
            >
              Off
            </Text>
          )}
        </View>
        {waiting > 0 ? (
          <View className="min-w-5 items-center rounded-full bg-primary px-1.5 py-0.5">
            <Text className="font-t3-medium text-xs text-primary-foreground">
              {waiting > 9 ? "9+" : waiting}
            </Text>
          </View>
        ) : null}
      </RowPressable>
      <ThemedSwitch
        accessibilityLabel={on ? "Turn the personal agent off" : "Turn the personal agent on"}
        value={on}
        disabled={toggle.busy}
        onValueChange={(next) => void toggle.set(next)}
      />
    </View>
  );
}
