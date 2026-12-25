// fwai: an AI answering for someone else (🔑, the permissions design §7b). In the owner's own threads
// an approval becomes a confirm card in every mode, worded by the server from the item it reads;
// only `t3_pending_request` has a narrow exception, which every one of its four conditions opens.

/** What the gate found out about a `t3_pending_request` approve, one field per §7b condition. */
export interface PendingApprovalFacts {
  /** 1: the owner's own run (no other account, no group chat), in full access and default interaction. */
  readonly ownerFullAccess: boolean;
  /** 2: the target thread descends from the caller's through delegated tasks only, and is not the caller's. */
  readonly strictDescendant: boolean;
  /** 3: a command, file read or file change with no full-access override and no push hooks. */
  readonly plainRequest: boolean;
  /** 4: approves this one request, not the rest of the session (`forSession`). */
  readonly once: boolean;
}

/** Whether the approve runs unasked, without a card. */
export const pendingApprovalRunsDirectly = (facts: PendingApprovalFacts) =>
  facts.ownerFullAccess && facts.strictDescendant && facts.plainRequest && facts.once;

/** Request kinds the narrow exception may approve; an elicitation or a permission never. */
export const PLAIN_REQUEST_KINDS: ReadonlySet<string> = new Set([
  "command",
  "file-read",
  "file-change",
]);

/** The server's own words for what approving means, per tool and action. */
const APPROVING: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  t3_pending_request: {
    approve: "Approves, for the agent that asked, a request another thread is waiting on.",
  },
  fwai_vault: {
    answer_approval: "Lets another account use one of your vault entries.",
  },
  fwai_personal_agent: {
    decide_request: "Answers, as you, a colleague's request to your personal agent.",
  },
  fwai_group_ai: {
    approve: "Approves, as you, what a group chat request is waiting on.",
    approve_for_run:
      "Approves, as you, what a group chat request is waiting on, and lets its later requests of the same kind through until it ends.",
  },
  fwai_group_schedules: {
    confirm: "Confirms, as you, a group's scheduled task so it runs on its schedule.",
  },
  fwai_local_device: {
    approve: "Lets a command run on your own computer.",
  },
  fwai_connect: {
    approve_device: "Lets a new device reach this environment through Connect.",
  },
  fwai_project_layout_commands: {
    approve:
      "Lets the server run this exact command whenever a worktree folder is created or removed in this project.",
  },
  fwai_thread_shares: {
    approve: "Shares a thread as an agent proposed.",
    approve_org_request: "Approves, as you, a request to share with your organization.",
    accept_invite: "Accepts, as you, an invitation to a shared thread.",
  },
  fwai_gateway: {
    connect: "Approves the gateway's sign-in as your account.",
  },
};

const DEFAULT_APPROVING = "Answers, as you, a request someone else made.";

/** The server's own words for issuing a credential (the `issueIdentity` row). */
const ISSUING: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  fwai_connect: {
    create_pairing_link:
      "Creates a pairing link: whoever opens it can connect a device to this environment.",
  },
  fwai_thread_shares: {
    create_invite_link:
      "Creates an invite link: whoever opens it can join this thread as the role it names.",
    create_guest_link:
      "Creates a guest link: whoever opens it can see this thread without an account.",
  },
  schedule_task: {
    rotate_webhook_token:
      "Makes a new secret URL for this task's webhook: whoever has it can start the task; the old URL stops working.",
  },
};

/** The card's server-written question for issuing a credential. */
export const issueQuestion = (tool: string, action: string | undefined) =>
  (action === undefined ? undefined : ISSUING[tool]?.[action]) ??
  "Creates a link or secret that lets someone reach this environment or your account.";

/** The card's server-written first line for an approval. */
const approvingText = (tool: string, action: string | undefined) =>
  (action === undefined ? undefined : APPROVING[tool]?.[action]) ?? DEFAULT_APPROVING;

const QUOTE_MAX = 600;

const quote = (text: string) =>
  JSON.stringify(text.length <= QUOTE_MAX ? text : `${text.slice(0, QUOTE_MAX)}…`);

/** What the server read of the pending item, for the card. */
export interface ApprovalSubject {
  readonly threadTitle?: string | undefined;
  readonly threadId?: string | undefined;
  /** The request's kind (`command`, `file-change`, …). */
  readonly kind?: string | undefined;
  /** What the asking agent's provider shows, as it recorded it. */
  readonly prompt?: string | undefined;
  readonly reason?: string | undefined;
  readonly fullAccessOverride?: boolean | undefined;
  readonly pushHooks?: boolean | undefined;
  /** A vault approval: the entry and the account asking. */
  readonly vaultEntry?: string | undefined;
  readonly requestedBy?: string | undefined;
  /** Other facts the server read of the item, as label and value. */
  readonly details?: ReadonlyArray<readonly [string, string]> | undefined;
  /** The item is a client's or the relay's: the card's arguments are all the server has. */
  readonly clientHeld?: boolean | undefined;
  /** The item was looked for and is not there (answered, gone, or never was). */
  readonly missing?: boolean | undefined;
  /** The server could not read where the item is kept. */
  readonly unreadable?: boolean | undefined;
}

export const CLIENT_HELD_TEXT =
  "The server cannot read this item itself; check the arguments below and the item before approving.";

/** The card's question: the server's words, then what it read of the item, never the AI's. */
export const approvalQuestion = (
  tool: string,
  action: string | undefined,
  subject: ApprovalSubject | undefined,
) => {
  const lines = [approvingText(tool, action)];
  if (subject === undefined) return lines.join("\n");
  if (subject.missing === true) {
    lines.push("The server found no such pending item: it may be answered already or gone.");
    return lines.join("\n");
  }
  if (subject.unreadable === true) {
    lines.push("The server could not read this item; check it before approving.");
    return lines.join("\n");
  }
  if (subject.clientHeld === true) {
    lines.push(CLIENT_HELD_TEXT);
    return lines.join("\n");
  }
  if (subject.threadId !== undefined) {
    lines.push(
      `Thread: ${subject.threadTitle === undefined ? "" : `${quote(subject.threadTitle)} `}(${subject.threadId})`,
    );
  }
  if (subject.kind !== undefined) lines.push(`Request: ${subject.kind}`);
  if (subject.vaultEntry !== undefined) lines.push(`Vault entry: ${quote(subject.vaultEntry)}`);
  if (subject.requestedBy !== undefined) lines.push(`Asked by account: ${subject.requestedBy}`);
  for (const [label, value] of subject.details ?? []) lines.push(`${label}: ${quote(value)}`);
  if (subject.prompt !== undefined) lines.push(`It shows: ${quote(subject.prompt)}`);
  if (subject.reason !== undefined) lines.push(`Its reason: ${quote(subject.reason)}`);
  if (subject.fullAccessOverride === true) {
    lines.push("It asks for full access past this thread's mode.");
  }
  if (subject.pushHooks === true) lines.push("It runs the repository's push hooks.");
  return lines.join("\n");
};
