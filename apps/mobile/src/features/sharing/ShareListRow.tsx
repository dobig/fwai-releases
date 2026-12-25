import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { ColleagueAvatar } from "../threads/ColleagueAvatar";

export type ShareRowLeading =
  | { readonly kind: "colleague"; readonly userId: string; readonly name: string }
  | { readonly kind: "symbol"; readonly name: AppSymbolName };

/** One person, project, organization or link in a grouped list, with its actions trailing. */
export function ShareListRow(props: {
  readonly leading: ShareRowLeading;
  readonly label: string;
  readonly detail?: string | null;
  readonly separated?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <View
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-2",
        props.separated && "border-t border-border-subtle",
      )}
    >
      <View className="size-6 items-center justify-center">
        {props.leading.kind === "colleague" ? (
          <ColleagueAvatar userId={props.leading.userId} name={props.leading.name} />
        ) : (
          <SymbolView name={props.leading.name} size={20} tintColorClassName="accent-icon" />
        )}
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {props.label}
        </Text>
        {props.detail ? (
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {props.detail}
          </Text>
        ) : null}
      </View>
      {props.children ? <View className="flex-row items-center">{props.children}</View> : null}
    </View>
  );
}

/** A compact text action for a list row. */
export function ShareRowAction(props: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly tone?: "default" | "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={6}
      className="min-h-11 justify-center px-2 active:opacity-60"
    >
      <Text
        className={cn(
          "font-t3-medium text-sm",
          props.disabled
            ? "text-foreground-muted"
            : props.tone === "danger"
              ? "text-danger-foreground"
              : "text-primary-text",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
