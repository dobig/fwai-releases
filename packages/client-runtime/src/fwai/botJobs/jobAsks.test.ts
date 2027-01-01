import { EnvironmentId, type FwaiJobAsk, ThreadId } from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { askLateText, asksInView, asksUnder, childrenInList } from "./jobAsks.ts";

const environmentId = EnvironmentId.make("local");
const WINDOW = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const id = (name: string) => ThreadId.make(name);

/** window > one > two > three; `side` is a side chat of the window's, `own` a thread of the user's. */
const LINEAGE: Record<string, readonly [string | null, string | null]> = {
  [WINDOW]: [null, null],
  one: [WINDOW, "subagent"],
  two: ["one", "subagent"],
  three: ["two", "subagent"],
  side: [WINDOW, "fork"],
  own: [null, null],
  help: ["own", "subagent"],
};
const shells =
  (gone: ReadonlyArray<string> = []) =>
  (threadId: ThreadId) => {
    const found = gone.includes(threadId) ? undefined : LINEAGE[threadId];
    return found === undefined
      ? null
      : {
          lineage: {
            parentThreadId: found[0] === null ? null : id(found[0]),
            relationshipToParent: found[1],
          },
        };
  };
const ask = (threadId: string, above: ReadonlyArray<string>): FwaiJobAsk => ({
  id: `ask-${threadId}`,
  threadId: id(threadId),
  title: threadId,
  above: above.map(id),
  since: 1,
  what: { kind: "approval" },
});
const asking = (names: ReadonlyArray<string>, environment = environmentId) =>
  names.map((name) => ({ environmentId: environment, id: id(name) }));

describe("what a thread shows of the tasks below it", () => {
  it("is in every thread above the one that asks, and in no other", () => {
    const asks = [ask("three", ["two", "one", WINDOW]), ask("one", [WINDOW])];
    expect(asksUnder(asks, WINDOW)).toHaveLength(2);
    expect(asksUnder(asks, id("two")).map(({ threadId }) => threadId)).toEqual(["three"]);
    expect(asksUnder(asks, id("three"))).toEqual([]);
  });

  it("leaves the Bot's tasks to the server's list, also what an agent is still to answer", () => {
    const listed = (parent: string, names: ReadonlyArray<string>, gone?: ReadonlyArray<string>) =>
      childrenInList({
        parent: { environmentId, threadId: id(parent) },
        asking: asking(names),
        asks: [ask("three", ["two", "one", WINDOW])],
        shellOf: shells(gone),
      });
    // Nothing of `one` is in the list: it is not the user's yet, so its card must not show.
    expect(listed(WINDOW, ["one", "three", "side"])).toEqual(["one", "three"]);
    expect(listed("one", ["two", "three"])).toEqual(["two", "three"]);
    // The lineage has a hole, and the list still says it.
    expect(listed("one", ["three"], ["two"])).toEqual(["three"]);
    expect(listed("own", ["help"])).toEqual([]);
  });

  it("does not speak for a task on another computer", () => {
    expect(
      childrenInList({
        parent: { environmentId, threadId: WINDOW },
        asking: asking(["one"], EnvironmentId.make("other")),
        asks: [],
        shellOf: shells(),
      }),
    ).toEqual([]);
  });

  it("says nothing of what ended, but to whoever answered too late", () => {
    const over = (name: string, as: "saved" | "closed" | "expired") => ({
      ...ask(name, []),
      ended: { as, at: 1 },
    });
    const asks = [ask("a", []), over("b", "saved"), over("c", "closed"), over("d", "expired")];
    const shown = (refused: ReadonlyArray<string>) =>
      asksInView(asks, (one) => one, new Set(refused)).map(({ threadId }) => threadId);
    expect(shown([])).toEqual(["a"]);
    expect(shown(["ask-c"])).toEqual(["a", "c"]);
    expect(askLateText({ title: "送货说明" }, { as: "saved", at: 1 }, mSource)).toMatch(
      /“送货说明”.*not used/u,
    );
    expect(askLateText({ title: "a" }, { as: "expired", at: 1 }, mSource)).toMatch(
      /already ended/u,
    );
  });
});
