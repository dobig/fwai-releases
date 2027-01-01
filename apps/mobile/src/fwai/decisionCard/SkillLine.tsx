// fwai: which skill an approval is for; a tap shows what the skill says of itself.
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export function SkillLine(props: {
  readonly text: string;
  readonly open: boolean;
  readonly onToggle: (open: boolean) => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.open }}
      hitSlop={8}
      onPress={() => props.onToggle(!props.open)}
      className="flex-row items-center gap-2 active:opacity-70"
    >
      <Text className="shrink font-sans text-sm text-foreground">{props.text}</Text>
      <SymbolView
        name={props.open ? "chevron.up" : "chevron.down"}
        size={12}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );
}
