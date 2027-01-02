// fwai: says that what the workbench shows is made up, during the tour.
import type { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";

import { Badge } from "../../components/ui/badge";
import { useExample } from "./exampleJobs";

export function ExampleBadge() {
  return (
    <Badge variant="info" size="sm" data-bot-example="">
      <T context="label on made-up data">Example</T>
    </Badge>
  );
}

export function ExampleNote({ environmentId }: { readonly environmentId: EnvironmentId }) {
  if (useExample(environmentId) === null) return null;
  return (
    <p className="flex px-4 pt-2.5 pb-0.5">
      <ExampleBadge />
    </p>
  );
}
