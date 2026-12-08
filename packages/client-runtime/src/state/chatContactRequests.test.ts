import { describe, expect, it } from "@effect/vitest";
import type { ChatAddContactOutcome } from "@t3tools/contracts";

import {
  chatAddContactOutcomeText,
  chatAddContactSucceeded,
  chatContactRequestCard,
} from "./chatContactRequests.ts";

const T0 = "2026-12-06T10:00:00.000Z";

describe("contact request cards", () => {
  it("offers accept, ignore and block on a request to the reader", () => {
    expect(
      chatContactRequestCard({
        id: "r1",
        direction: "incoming",
        userId: "usr_alice",
        username: "alice",
        createdAt: T0,
      }),
    ).toEqual({
      id: "r1",
      userId: "usr_alice",
      name: "alice",
      direction: "incoming",
      detail: "Wants to add you as a contact",
      actions: ["accept", "ignore", "block"],
    });
  });

  it("shows the reader's own request as waiting, ignored or not, with withdraw", () => {
    expect(
      chatContactRequestCard({
        id: "r2",
        direction: "outgoing",
        userId: "usr_bob",
        username: null,
        createdAt: T0,
      }),
    ).toMatchObject({
      name: "Someone",
      detail: "Waiting for them to accept",
      actions: ["withdraw"],
    });
  });

  it("words every outcome, and tells problems from successes", () => {
    const outcomes: ReadonlyArray<ChatAddContactOutcome> = [
      "sent",
      "contact_added",
      "already_contact",
      "not_found",
      "self",
      "blocked",
      "request_limit",
      "cooldown",
      "email_lookup_unavailable",
    ];
    const texts = outcomes.map((outcome) => chatAddContactOutcomeText(outcome, "bob"));
    expect(new Set(texts).size).toBe(outcomes.length);
    expect(chatAddContactOutcomeText("not_found", null)).toBe("User not found.");
    expect(chatAddContactOutcomeText("email_lookup_unavailable", null)).toBe(
      "Adding by email isn't available yet. Use their username.",
    );
    expect(chatAddContactOutcomeText("sent", "bob")).toBe(
      "Request sent. bob becomes your contact once they accept.",
    );
    expect(outcomes.filter(chatAddContactSucceeded)).toEqual([
      "sent",
      "contact_added",
      "already_contact",
    ]);
  });
});
