import type { FwaiGatewayConnectionState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { endingGatewaySession, isEndedGatewaySession } from "./endedGatewaySession";

it("knows a session it ended before the server pushes it, not a failed end or a new session", async () => {
  const connected = (): FwaiGatewayConnectionState => ({ status: "connected", username: "ada" });
  const state = connected();
  await endingGatewaySession(
    () => state,
    async () => ({ _tag: "Failure" }),
  );
  expect(isEndedGatewaySession(state)).toBe(false);
  await endingGatewaySession(
    () => state,
    async () => ({ _tag: "Success" }),
  );
  expect(isEndedGatewaySession(state)).toBe(true);
  expect(isEndedGatewaySession(connected())).toBe(false);
});
