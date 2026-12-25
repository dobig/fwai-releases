import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { SymbolView } from "../components/ui/AppSymbol";

/** The thread's link groups (#21): how many threads it is linked with. */
export type FwaiLinked = { readonly count: number; readonly onPress: () => void } | null;

/** The floating control's "N linked" segment; its measured width shrinks the status label. */
export function useFwaiLinkedPill(
  linked: FwaiLinked | undefined,
  settleWidth: (next: number) => (current: number) => number,
) {
  const [width, setWidth] = useState(0);
  const current = linked ?? null;
  return {
    has: current !== null,
    width: current !== null ? width : 0,
    render: (separated: boolean) =>
      current !== null ? (
        <FwaiLinkedPill
          linked={current}
          separated={separated}
          onWidth={(next) => setWidth(settleWidth(next))}
        />
      ) : null,
  };
}

function FwaiLinkedPill(props: {
  readonly linked: NonNullable<FwaiLinked>;
  readonly separated: boolean;
  readonly onWidth: (width: number) => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${plural(
        { count: props.linked.count },
        {
          one: part`Linked with ${{ count: props.linked.count }} thread`,
          other: part`Linked with ${{ count: props.linked.count }} threads`,
        },
      )}`}
      accessibilityHint={gt`Opens this thread's link groups`}
      onPress={props.linked.onPress}
      onLayout={(event) => props.onWidth(event.nativeEvent.layout.width)}
      className="h-11 flex-row items-center gap-1.5 px-3 active:opacity-70"
    >
      {props.separated ? <View className="absolute left-0 h-4 w-px bg-border" /> : null}
      <SymbolView name="link" size={13} tintColorClassName="accent-foreground-muted" />
      <Text className="font-t3-medium text-xs tabular-nums" numberOfLines={1}>
        {props.linked.count} linked
      </Text>
    </Pressable>
  );
}
