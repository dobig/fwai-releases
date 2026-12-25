import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

const TONES = {
  ai: { box: "rounded bg-primary/10 px-1.5 py-0.5", text: "text-primary-text" },
  warning: { box: "rounded bg-warning px-1.5 py-0.5", text: "text-warning-foreground" },
  muted: { box: "rounded bg-subtle px-1.5 py-0.5", text: "text-foreground-muted" },
} as const;

/**
 * A small read-only label after a name: "AI", "External" for someone outside the organization,
 * or an AI's "Offline". Not a `Chip`, which is a control and larger.
 */
export function ChatBadge(props: { readonly tone: keyof typeof TONES; readonly label: string }) {
  const tone = TONES[props.tone];
  return (
    <View accessible={false} className={tone.box}>
      <Text className={`font-t3-medium text-3xs ${tone.text}`}>{props.label}</Text>
    </View>
  );
}
