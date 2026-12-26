// fwai: a plugin manifest's icon on desktop and web. The icon table loads only once a plugin entry
// renders; until then an empty icon of the same size holds its place.
import type { FwaiPluginIconId } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

const FwaiPluginIconSet = lazy(() => import("./fwaiPluginIconSet"));

export function FwaiPluginIcon(props: {
  readonly icon: FwaiPluginIconId | undefined;
  readonly className?: string;
}) {
  return (
    <Suspense
      fallback={
        <svg aria-hidden width={24} height={24} viewBox="0 0 24 24" className={props.className} />
      }
    >
      <FwaiPluginIconSet {...props} />
    </Suspense>
  );
}
