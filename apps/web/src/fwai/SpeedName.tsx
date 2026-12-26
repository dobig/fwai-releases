// fwai: a model speed as the picker shows it (dobig/fwai_code#843). A component, so the upstream
// line that shows the label is the only one we change.
import { useMessages } from "gt-react";

import { shownOptionName } from "./storedNames";

export function SpeedName({ label }: { readonly label: string }) {
  return shownOptionName({ id: "serviceTier" }, label, useMessages());
}
