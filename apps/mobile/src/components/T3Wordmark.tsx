import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 94.5 / 57;
  return (
    <Svg
      accessibilityLabel="fwai"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15.5 37 94.5 57"
    >
      <ThemedPath
        d="M19.5 94V67H15.5V56H19.5V52.5C19.5 42.5 25.5 37 36 37H45V48H38.5C34.3 48 32.5 49.8 32.5 54V56H44V67H32.5V94ZM46 54H59L66.8 80L74.5 54H85L92.7 80L100.5 54H110L97.5 94H87.5L79.8 69L72 94H62Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
