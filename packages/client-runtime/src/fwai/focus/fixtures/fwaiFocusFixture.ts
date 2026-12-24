// fwai: Focus from memory for dev builds. Some 100 tasks over five projects on two connected
// computers, plus a disconnected one, covering every kind of card Focus shows. Answers change
// memory only. Apps load it with a dynamic import behind their dev-build check (as the chat
// fixture), so production bundles never contain it.
import {
  EnvironmentId,
  FwaiLocalExecutionId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ThreadShell,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderRequestKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AsyncResult, type AtomRegistry } from "effect/reactivity";

import { parseThreadKey, threadKey } from "../../../state/entities.ts";
import { fwaiLocalExecRequestId } from "../../../state/fwaiLocalExec.ts";
import {
  presentThreadShell,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "../../../state/models.ts";
import type { AtomCommandResult } from "../../../state/runtime.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "../../../state/threadRequests.ts";
import { pendingSubagentRequestsByThread } from "../../../state/threadShell.ts";
import type { FocusThreadAccess } from "../focusApprovals.ts";
import type { FocusAtomInputs } from "../focusAtoms.ts";
import type { FocusEnvironment } from "../focusClassify.ts";

const FOCUS_FIXTURE_STUDIO = EnvironmentId.make("focus-fixture-studio");
const FOCUS_FIXTURE_LAPTOP = EnvironmentId.make("focus-fixture-laptop");
export const FOCUS_FIXTURE_OFFLINE = EnvironmentId.make("focus-fixture-build-box");

/** This command's approval fails the first time it is answered, to show a retry. */
export const FOCUS_FIXTURE_FLAKY_COMMAND = "vp test run apps/web/src/flaky.test.ts";

const MINUTE = 60_000;
const PROVIDER = ProviderInstanceId.make("codex");

const environments: ReadonlyArray<FocusEnvironment> = [
  { environmentId: FOCUS_FIXTURE_STUDIO, name: "Mac Studio", connected: true },
  { environmentId: FOCUS_FIXTURE_LAPTOP, name: "MacBook Pro", connected: true },
  { environmentId: FOCUS_FIXTURE_OFFLINE, name: "Build box", connected: false },
];

const PROJECTS = [
  [FOCUS_FIXTURE_STUDIO, "studio-fwai", "fwai_code", "github.com/dobig/fwai_code"],
  [FOCUS_FIXTURE_STUDIO, "studio-gateway", "llm_gateway", "github.com/dobig/llm_gateway"],
  [FOCUS_FIXTURE_STUDIO, "studio-app", "fwai_app", "github.com/dobig/fwai_app"],
  [FOCUS_FIXTURE_LAPTOP, "laptop-fwai", "fwai_code", "github.com/dobig/fwai_code"],
  [FOCUS_FIXTURE_LAPTOP, "laptop-lab", "mobile-lab", "github.com/dobig/mobile-lab"],
  [FOCUS_FIXTURE_OFFLINE, "offline-fwai", "fwai_code", "github.com/dobig/fwai_code"],
] as const;

type FixtureProject = (typeof PROJECTS)[number][1];

interface FixtureThread {
  readonly environmentId: EnvironmentId;
  readonly shell: OrchestrationV2ThreadShell;
}

interface FixtureState {
  readonly threads: ReadonlyArray<FixtureThread>;
  /** Request details by asking thread. */
  readonly requests: ReadonlyMap<string, PendingThreadRequests>;
  /** Requests whose next answer fails once. */
  readonly failOnce: ReadonlySet<string>;
  /** Tasks, by key, whose next settle fails once. */
  readonly settleFailsOnce: ReadonlySet<string>;
  /** Tasks, by key, shared to this account to read only. */
  readonly readOnly: ReadonlySet<string>;
}

const environmentOf = (project: FixtureProject) =>
  PROJECTS.find((entry) => entry[1] === project)![0];

const APPROVE_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "accept", label: "Allow once" },
  { decision: "acceptForSession", label: "Allow for this session" },
  { decision: "acceptAlways", label: "Always allow" },
  { decision: "decline", label: "Deny" },
];

function makeState(nowMs: number): FixtureState {
  const at = (minutesAgo: number) => DateTime.makeUnsafe(nowMs - minutesAgo * MINUTE);
  const threads: FixtureThread[] = [];
  const requests = new Map<string, PendingThreadRequests>();
  let sequence = 0;

  const thread = (
    project: FixtureProject,
    title: string,
    patch: Partial<OrchestrationV2ThreadShell> = {},
  ): OrchestrationV2ThreadShell => {
    const id = ThreadId.make(`focus-fixture-${++sequence}`);
    const runId = RunId.make(`focus-fixture-run-${sequence}`);
    const shell: OrchestrationV2ThreadShell = {
      id,
      projectId: ProjectId.make(project),
      title,
      providerInstanceId: PROVIDER,
      modelSelection: { instanceId: PROVIDER, model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      latestRunId: runId,
      latestRunRequestedAt: at(30),
      latestRunStartedAt: at(30),
      activeRunId: runId,
      status: "running",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: at(30),
      hasActionableProposedPlan: false,
      itemCount: 12,
      visibleItemCount: 12,
      createdAt: at(120),
      updatedAt: at(1),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(40),
      deletedAt: null,
      ...patch,
    };
    threads.push({ environmentId: environmentOf(project), shell });
    return shell;
  };

  const ask = (
    shell: OrchestrationV2ThreadShell,
    kind: OrchestrationV2PendingRuntimeRequestSummary["kind"],
    requestId: RuntimeRequestId,
    minutesAgo: number,
    extra: Partial<OrchestrationV2PendingRuntimeRequestSummary> = {},
  ) => {
    const index = threads.findIndex((entry) => entry.shell.id === shell.id);
    const updated: OrchestrationV2ThreadShell = {
      ...shell,
      status: "waiting",
      activityRunStatus: "waiting",
      pendingRuntimeRequest: { id: requestId, kind, createdAt: at(minutesAgo), ...extra },
    };
    threads[index] = { environmentId: threads[index]!.environmentId, shell: updated };
    return updated;
  };

  const approve = (
    project: FixtureProject,
    title: string,
    requestKind: ProviderRequestKind,
    detail: string,
    minutesAgo: number,
    overrides: Partial<ThreadPendingApproval> = {},
    parent?: OrchestrationV2ThreadShell,
  ) => {
    const base = thread(
      project,
      title,
      parent === undefined
        ? {}
        : {
            lineage: {
              rootThreadId: parent.id,
              parentThreadId: parent.id,
              relationshipToParent: "subagent",
            },
            creationSource: "mcp",
          },
    );
    const requestId =
      overrides.requestId ?? RuntimeRequestId.make(`focus-fixture-request-${sequence}`);
    ask(base, requestKind, requestId, minutesAgo);
    const approval: ThreadPendingApproval = {
      requestId,
      requestKind,
      createdAt: DateTime.formatIso(at(minutesAgo)),
      detail,
      options: APPROVE_OPTIONS,
      responseCapability: "live",
      ...overrides,
    };
    requests.set(threadKey({ environmentId: environmentOf(project), threadId: base.id }), {
      approvals: [approval],
      userInputs: [],
    });
    return base;
  };

  const question = (
    project: FixtureProject,
    title: string,
    questions: ReadonlyArray<ThreadUserInputQuestion>,
    minutesAgo: number,
    blocking = true,
  ) => {
    const base = thread(project, title);
    const requestId = RuntimeRequestId.make(`focus-fixture-question-${sequence}`);
    ask(base, "user_input", requestId, minutesAgo, blocking ? {} : { blocking: false });
    requests.set(threadKey({ environmentId: environmentOf(project), threadId: base.id }), {
      approvals: [],
      userInputs: [
        {
          requestId,
          createdAt: DateTime.formatIso(at(minutesAgo)),
          questions,
          // As `derivePendingThreadRequests` reads a question the run keeps working past.
          ...(blocking
            ? { responseCapability: "live" as const, dismissible: false }
            : {
                responseCapability: "message" as const,
                responseMode: "message" as const,
                dismissible: true,
              }),
        },
      ],
    });
  };

  const choice = (id: string, header: string, text: string, labels: ReadonlyArray<string>) => ({
    id,
    header,
    question: text,
    options: labels.map((label) => ({ label, description: label })),
    multiSelect: false,
  });

  // Same-kind commands across four threads and two computers: one group.
  approve(
    "studio-fwai",
    "Fix the relay reconnect test",
    "command",
    "vp test run apps/server/src/relay.test.ts",
    42,
  );
  approve(
    "studio-fwai",
    "Thread list keyboard nav",
    "command",
    "vp test run apps/web/src/threadList.test.ts",
    31,
  );
  approve(
    "laptop-fwai",
    "Mobile composer drafts",
    "command",
    "vp test run apps/mobile/src/composer.test.ts",
    25,
  );
  approve("studio-gateway", "Gateway session refresh", "command", FOCUS_FIXTURE_FLAKY_COMMAND, 18);
  // Commands that look alike but must stay apart.
  approve("studio-fwai", "Release notes for 1.0.16", "command", "git push", 55);
  approve("studio-fwai", "Rewrite branch history", "command", "git push --force", 50);
  approve("laptop-fwai", "Check working tree", "command", "git status", 12);
  approve("laptop-fwai", "Clean build output", "command", "git status && rm -rf dist", 11);
  approve("studio-app", "Reset dependencies", "command", "rm -rf node_modules", 9, {
    options: [
      { decision: "accept", label: "Allow once", warning: "Deletes files outside the worktree." },
      { decision: "decline", label: "Deny" },
    ],
  });
  approve("studio-gateway", "Read the deploy logs", "file-read", "deploy/logs/2026-12-21.log", 7);
  approve("studio-gateway", "Read the env template", "file-read", ".env.example", 6);
  // A command for the owner's own computer (run_on_local).
  approve("laptop-lab", "Open the simulator build", "command", "open ~/Downloads/build.app", 15, {
    requestId: fwaiLocalExecRequestId(FwaiLocalExecutionId.make("focus-fixture-local")),
    options: [
      { decision: "decline", label: "Deny" },
      { decision: "accept", label: "Run" },
    ],
  });
  // A subagent's approval, answered on the subagent and shown under its parent.
  const parent = thread("studio-fwai", "Move relay to Node");
  approve("studio-fwai", "Update relay migrations", "command", "pnpm install", 20, {}, parent);

  question(
    "studio-app",
    "Pick the onboarding copy",
    [
      {
        ...choice("tone", "Tone", "Which tone should onboarding use?", [
          "Plain",
          "Friendly",
          "Formal",
        ]),
        allowCustomAnswer: false,
      },
    ],
    34,
  );
  question(
    "laptop-lab",
    "Plan the TestFlight build",
    [
      choice("variant", "Variant", "Which app variant?", ["Preview", "Production"]),
      choice("track", "Track", "Which TestFlight group?", ["Internal", "External"]),
      choice("notes", "Notes", "Include the changelog?", ["Yes", "No"]),
    ],
    28,
  );
  question(
    "studio-fwai",
    "Benchmark the shell stream",
    [choice("scope", "Scope", "Also profile mobile?", ["Yes", "No"])],
    5,
    false,
  );

  thread("studio-gateway", "Nightly billing export", {
    status: "failed",
    activeRunId: null,
    latestRunCompletedAt: at(14),
    lastError: "Process exited with code 1",
    lastErrorClass: "provider_error",
  });
  thread("studio-fwai", "Index the docs search", { updatedAt: at(45) });
  thread("laptop-lab", "Translate settings strings", {
    status: "failed",
    activeRunId: null,
    latestRunCompletedAt: at(8),
    lastError: "Usage limit reached",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 90 * MINUTE)),
  });
  thread("studio-app", "Plan the settings redesign", {
    status: "completed",
    activeRunId: null,
    latestRunCompletedAt: at(16),
    interactionMode: "plan",
    hasActionableProposedPlan: true,
  });
  const signIn = thread("studio-gateway", "Sync Linear issues");
  ask(signIn, "auth_refresh", RuntimeRequestId.make("focus-fixture-sign-in"), 22);

  const runningTitles = [
    "Refactor the shell reducer",
    "Add OTA rollback",
    "Speed up thread search",
    "Tidy the settings page",
    "Profile the sidebar",
    "Port the relay tests",
  ];
  const runningProjects: ReadonlyArray<FixtureProject> = [
    "studio-fwai",
    "studio-gateway",
    "studio-app",
    "laptop-fwai",
    "laptop-lab",
  ];
  for (let index = 0; index < 60; index++) {
    thread(
      runningProjects[index % runningProjects.length]!,
      `${runningTitles[index % runningTitles.length]} ${index + 1}`,
    );
  }
  // Real reports end in a line or two of conclusion after longer work notes.
  const finishedRuns: ReadonlyArray<readonly [title: string, report: string]> = [
    [
      "Fix the relay reconnect test",
      "The test raced the socket close against the retry timer.\n\n- Waits on the close event instead of a fixed delay\n- Runs 200 times in a loop without a failure\n\nAll 46 relay tests pass and the branch is pushed.",
    ],
    [
      "Bump expo-updates to 58.0.9",
      "Updated the package and the lockfile. The fingerprint changed, so this needs a new native build before it can ship over the air.",
    ],
    [
      "Thread list keyboard nav",
      "Arrow keys now move between rows and Enter opens the thread. Home and End jump to the first and last row, and focus survives a list refresh.\n\nI did not change the mouse behaviour.",
    ],
    [
      "Translate the Labs page",
      "Added the eleven locales and ran `vp run i18n:check`, which passes. German and Polish strings are noticeably longer than English; they still fit on a 390-point screen without wrapping the switch labels.",
    ],
    [
      "Investigate the slow sidebar on iPad",
      "## Findings\n\n1. Every shell update re-rendered all 400 rows because the row props held a fresh callback each time.\n2. The project folder headers measured text on every frame while scrolling.\n\n## Change\n\nMemoised the row callbacks and cached the header widths. Scrolling a 400-thread sidebar now holds 120 fps on the iPad Pro simulator, up from about 70.",
    ],
    ["Clean up old worktrees", "Removed 14 merged worktrees and freed 38 GB."],
    [
      "Review PR #741",
      "Left four comments: two naming nits, one missing test for the empty state, and a question about the retry budget. Nothing blocking.",
    ],
    [
      "Draft the release notes for 1.0.33",
      "The draft is in `docs/releases/1.0.33.md`. It covers Focus on web, the terms of service page and the agent memory fix, and leaves out the internal relay work. Please check the wording of the first paragraph before it goes out.",
    ],
    [
      "Check the nightly build",
      "The nightly build failed on the Android lint step because of an unused import in `ChatScheduleCard.tsx`. I removed it and reran the job, which passed in 11 minutes.",
    ],
    [
      "Reproduce the duplicate push bug",
      "Could not reproduce it on staging with two phones and a tablet over 30 minutes. The logs from the report show the same notification id twice, which points at the retry in the push worker rather than the client.",
    ],
    ["Update the onboarding screenshots", "Replaced all six screenshots in light and dark mode."],
    [
      "Profile cold start on Android",
      "Cold start is 1.9 s on the Pixel 8 emulator. Most of it is the JS bundle parse (0.8 s) and the first environment connection (0.6 s); the rest is spread thin. Moving the chat module behind a lazy import would save about 0.2 s.",
    ],
  ];
  const finished: OrchestrationV2ThreadShell[] = [];
  for (let index = 0; index < finishedRuns.length; index++) {
    const project = runningProjects[index % runningProjects.length]!;
    const [title, report] = finishedRuns[index]!;
    const shell = thread(project, title, {
      status: "completed",
      activeRunId: null,
      latestRunCompletedAt: at(3 + index * 4),
      lastVisitedAt: at(90),
      latestVisibleMessage: {
        id: MessageId.make(`focus-fixture-finished-${index + 1}`),
        role: "assistant",
        text: report,
        updatedAt: at(3 + index * 4),
      },
    });
    finished.push(shell);
  }
  const finishedKey = (index: number) => {
    const shell = finished[index]!;
    return threadKey({
      environmentId: environmentOf(runningProjects[index % runningProjects.length]!),
      threadId: shell.id,
    });
  };
  for (let index = 0; index < 5; index++) {
    thread("studio-app", `Read earlier ${index + 1}`, {
      status: "completed",
      activeRunId: null,
      latestRunCompletedAt: at(200),
      lastVisitedAt: at(100),
    });
  }
  for (let index = 0; index < 8; index++) {
    thread("offline-fwai", `Overnight build ${index + 1}`);
  }

  return {
    threads,
    requests,
    failOnce: new Set([FOCUS_FIXTURE_FLAKY_COMMAND]),
    settleFailsOnce: new Set([finishedKey(0)]),
    readOnly: new Set([finishedKey(1)]),
  };
}

function presentShells(state: FixtureState): ReadonlyArray<EnvironmentThreadShell> {
  const byEnvironment = new Map<EnvironmentId, OrchestrationV2ThreadShell[]>();
  for (const { environmentId, shell } of state.threads) {
    const list = byEnvironment.get(environmentId) ?? [];
    list.push(shell);
    byEnvironment.set(environmentId, list);
  }
  return [...byEnvironment].flatMap(([environmentId, shells]) => {
    const rolledUp = pendingSubagentRequestsByThread(shells);
    return shells.map((shell) => {
      const request = rolledUp.get(shell.id) ?? null;
      return presentThreadShell(
        environmentId,
        shell,
        request === "user_only_input" ? "user_input" : request,
      );
    });
  });
}

const FULL_ACCESS: FocusThreadAccess = {
  canOperate: true,
  capabilities: null,
  canDecideLocal: true,
  sharedEnvironment: false,
};

/** A thread another account shared to read only, in that account's environment. */
const READ_ONLY_ACCESS: FocusThreadAccess = {
  canOperate: false,
  capabilities: { sendMessages: false, answerApprovals: false, answerQuestions: false },
  canDecideLocal: false,
  sharedEnvironment: true,
};

export interface FocusFixtureResponse {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: ThreadId; readonly requestId: RuntimeRequestId };
}

export function makeFocusFixture(options: { readonly nowMs: number }) {
  const initial = makeState(options.nowMs);
  const stateAtom = Atom.make(initial).pipe(Atom.keepAlive, Atom.withLabel("focus-fixture:state"));
  const shellsAtom = Atom.make((get) => presentShells(get(stateAtom))).pipe(
    Atom.withLabel("focus-fixture:shells"),
  );
  const projects: ReadonlyArray<EnvironmentProject> = PROJECTS.map(
    ([environmentId, id, title, canonicalKey]) => ({
      environmentId,
      id: ProjectId.make(id),
      title,
      workspaceRoot: `/work/${title}`,
      repositoryIdentity: {
        canonicalKey,
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://${canonicalKey}`,
        },
      },
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(options.nowMs)),
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(options.nowMs)),
    }),
  );

  const childInputs = Atom.family((key: string) =>
    Atom.make((get) => {
      const parent = parseThreadKey(key);
      return get(shellsAtom).filter(
        (shell) =>
          shell.environmentId === parent.environmentId &&
          shell.lineage.parentThreadId === parent.threadId &&
          shell.source.pendingRuntimeRequest !== null,
      );
    }),
  );
  const pendingRequests = Atom.family((key: string) =>
    Atom.make((get) => get(stateAtom).requests.get(key) ?? null),
  );
  const accessAtom = Atom.make(FULL_ACCESS);
  const readOnlyAccessAtom = Atom.make(READ_ONLY_ACCESS);

  const inputs: FocusAtomInputs = {
    threadShellsAtom: shellsAtom,
    projectsAtom: Atom.make(projects),
    environmentsAtom: Atom.make(environments),
    childThreadInputsAtom: (ref) => childInputs(threadKey(ref)),
    pendingRequestsAtom: (ref) => pendingRequests(threadKey(ref)),
    accessAtom: (ref) => (initial.readOnly.has(threadKey(ref)) ? readOnlyAccessAtom : accessAtom),
    now: () => options.nowMs,
  };

  /** The request leaves the thread, which runs again; a flaky one fails its first answer. */
  const resolve = (
    registry: AtomRegistry.AtomRegistry,
    response: FocusFixtureResponse,
  ): AtomCommandResult<undefined, Error> => {
    const state = registry.get(stateAtom);
    const key = threadKey({
      environmentId: response.environmentId,
      threadId: response.input.threadId,
    });
    const detail = state.requests.get(key);
    const flaky = detail?.approvals.find(
      (approval) =>
        approval.requestId === response.input.requestId &&
        approval.detail !== undefined &&
        state.failOnce.has(approval.detail),
    );
    if (flaky?.detail !== undefined) {
      const failOnce = new Set(state.failOnce);
      failOnce.delete(flaky.detail);
      registry.set(stateAtom, { ...state, failOnce });
      return AsyncResult.fail(new Error("The fixture fails this answer once."));
    }
    const requests = new Map(state.requests);
    const remaining: PendingThreadRequests = {
      approvals: (detail?.approvals ?? []).filter(
        (approval) => approval.requestId !== response.input.requestId,
      ),
      userInputs: (detail?.userInputs ?? []).filter(
        (input) => input.requestId !== response.input.requestId,
      ),
    };
    const cleared = remaining.approvals.length === 0 && remaining.userInputs.length === 0;
    if (cleared) requests.delete(key);
    else requests.set(key, remaining);
    const updatedAt = DateTime.makeUnsafe(options.nowMs);
    const threads = state.threads.map((entry) =>
      entry.environmentId === response.environmentId &&
      entry.shell.id === response.input.threadId &&
      entry.shell.pendingRuntimeRequest?.id === response.input.requestId
        ? {
            environmentId: entry.environmentId,
            shell: {
              ...entry.shell,
              status: "running" as const,
              activityRunStatus: "running" as const,
              pendingRuntimeRequest: null,
              updatedAt,
            },
          }
        : entry,
    );
    registry.set(stateAtom, { ...state, threads, requests });
    return AsyncResult.success(undefined);
  };

  const updateThread = (
    registry: AtomRegistry.AtomRegistry,
    ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
    patch: Partial<OrchestrationV2ThreadShell>,
  ): AtomCommandResult<undefined, Error> => {
    const state = registry.get(stateAtom);
    if (
      !state.threads.some(
        (entry) => entry.environmentId === ref.environmentId && entry.shell.id === ref.threadId,
      )
    ) {
      return AsyncResult.fail(new Error("The fixture has no such task."));
    }
    const threads = state.threads.map((entry) =>
      entry.environmentId === ref.environmentId && entry.shell.id === ref.threadId
        ? { environmentId: entry.environmentId, shell: { ...entry.shell, ...patch } }
        : entry,
    );
    registry.set(stateAtom, { ...state, threads });
    return AsyncResult.success(undefined);
  };

  let sent = 0;
  /** A message to a task runs it again; one to a project starts a new running task there. */
  const send = (
    registry: AtomRegistry.AtomRegistry,
    input:
      | {
          readonly kind: "task";
          readonly ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
          readonly text: string;
        }
      | {
          readonly kind: "newTask";
          readonly environmentId: EnvironmentId;
          readonly projectId: ProjectId;
          readonly text: string;
        },
  ): AtomCommandResult<
    { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
    Error
  > => {
    const at = DateTime.makeUnsafe(options.nowMs);
    if (input.kind === "task") {
      const result = updateThread(registry, input.ref, {
        status: "running",
        activityRunStatus: "running",
        latestUserMessageAt: at,
        updatedAt: at,
      });
      return result._tag === "Success"
        ? AsyncResult.success(input.ref)
        : AsyncResult.fail(new Error("The fixture has no such task."));
    }
    const state = registry.get(stateAtom);
    const template = state.threads[0]?.shell;
    if (template === undefined) return AsyncResult.fail(new Error("The fixture is empty."));
    const id = ThreadId.make(`focus-fixture-sent-${++sent}`);
    const runId = RunId.make(`focus-fixture-sent-run-${sent}`);
    const shell: OrchestrationV2ThreadShell = {
      ...template,
      id,
      projectId: input.projectId,
      title: input.text.slice(0, 60),
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      activityRunStatus: "running",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: at,
      createdAt: at,
      updatedAt: at,
      lastVisitedAt: at,
    };
    registry.set(stateAtom, {
      ...state,
      threads: [...state.threads, { environmentId: input.environmentId, shell }],
    });
    return AsyncResult.success({ environmentId: input.environmentId, threadId: id });
  };

  return {
    inputs,
    /** Settles or unsettles a task, as the sidebar's settle and its undo do. */
    setSettled: (
      registry: AtomRegistry.AtomRegistry,
      ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
      settled: boolean,
    ): AtomCommandResult<undefined, Error> => {
      const state = registry.get(stateAtom);
      const key = threadKey(ref);
      if (state.readOnly.has(key)) {
        return AsyncResult.fail(new Error("You can only read this task."));
      }
      if (settled && state.settleFailsOnce.has(key)) {
        const settleFailsOnce = new Set(state.settleFailsOnce);
        settleFailsOnce.delete(key);
        registry.set(stateAtom, { ...state, settleFailsOnce });
        return AsyncResult.fail(new Error("The fixture fails this settle once."));
      }
      return updateThread(
        registry,
        ref,
        settled
          ? { settledOverride: "settled", settledAt: DateTime.makeUnsafe(options.nowMs) }
          : { settledOverride: null, settledAt: null },
      );
    },
    send,
    respondToApproval: async (
      registry: AtomRegistry.AtomRegistry,
      response: FocusFixtureResponse & {
        readonly input: { readonly decision: ProviderApprovalDecision };
      },
    ) => resolve(registry, response),
    respondToUserInput: async (
      registry: AtomRegistry.AtomRegistry,
      response: FocusFixtureResponse & {
        readonly input: { readonly answers: Readonly<Record<string, unknown>> };
      },
    ) => resolve(registry, response),
  };
}
