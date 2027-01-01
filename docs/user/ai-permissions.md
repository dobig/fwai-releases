# AI permissions and confirm cards

fwai decides what an agent may do with fwai's own tools (threads, projects, settings, the vault,
chats, pull requests and so on) in two steps: whether it **may** do it at all, and whether it does it
**without asking** you. Your own threads may do everything you may do; a group AI may do only what
you granted it. The thread's [permission mode](./permission-modes.md) then decides what still waits
for you.

## Confirm cards

When a tool call needs you, the agent stops at a **Needs your approval** card in its thread. The
card says, in fwai's own words, what the call would do; for a call that keeps working afterwards
(a setting, an MCP server, a provider) it says so. **Approve** lets that one call run; **Decline**
tells the agent you did not approve it. Only you can answer, from your own signed-in device; an
agent can never answer a card, not even one in another thread. A card nobody answers expires after
an hour, and restarting the environment ends every waiting card as not approved. Only the cards
in your agent's window for [work you approved for a colleague](personal-agent.md#work-you-approve-for-a-colleague)
wait as long as it takes; such work has limits of its own in every mode.

What waits for a card depends on the permission mode:

- **Supervised** and **Auto-accept edits**: everything beyond reading and replying, such as sending
  to other threads, opening a browser, creating a pull request or changing the environment. Reading
  something sensitive also waits: all your direct messages, other CLI sessions, or the list of your
  credentials.
- **Auto**: work inside the thread and its repository goes ahead, merging a pull request aside, and
  so does using a vault entry its project may use, by name; changes to the environment, your account
  and your devices still wait.
- **Full access**: almost everything goes ahead. These still wait, and this cannot be turned off:
  - approving something on someone's behalf (another thread's request, a share, a device, a group
    AI's request); an agent approves by itself only single commands and file accesses of the tasks it
    delegated in the same turn, and [fwai Bot](personal-agent.md) those of its own tasks
    in **Auto**;
  - changes that keep applying to every thread later, such as security settings, project scripts,
    MCP servers and providers (ordinary settings go ahead);
  - anything that opens your machine to others: network access, publishing a project, fwai
    Connect, pairing links;
  - anything that cannot be undone: spending usage, deleting synced files, clearing chat history;
  - managing your groups and contacts;
  - actions that would cut off the agent's own run, such as updating the server or restarting the
    desktop app. Some of these, like turning off the provider it runs on, are refused outright.

In **Plan** mode an agent only reads, and refuses the sensitive reads above. A delegated task never runs in a wider mode than the thread
that started it, and its calls that act on your account or devices always wait for a card.

## Group AI permissions

Each AI you add to a group has its own permissions. Set them when you add it, and later in its
**Settings** in the group; only you, its owner, see them.

- **Preset**: where to start. **Standard** (the default) has what most AIs need and cannot ask for
  more. **Developer** adds what it needs to take a pull request from a change to merged in its own
  project: merging, watching and linking pull requests, writing their review guides, and creating
  worktrees. It may ask you for anything else an AI can be given, such as your other threads or
  secrets. **Everything (owner's)** has everything you may do there that an AI can be given. Change
  single permissions after picking one; picking another preset replaces them.
- An AI you set to **Developer** before it included these keeps the permissions it had. To give it
  the new ones, add them one by one, or pick another preset and then **Developer** again, which
  resets its other permissions to the preset's.
- **Run mode**: **Same as its thread**, or a mode of its own. In **Full access** it does what it is
  allowed without asking, apart from the actions listed above; in the others, more of it waits for
  your approval in the group, and it never goes past its thread's own mode.
- **Permissions**: what it may do **In the group**, with **Threads and work on your computer**, and
  with **Settings and services on your computer**, plus which MCP servers it may use. **Add
  permission** searches by name, purpose or the tool that needs it, so you can find a permission
  from a tool an AI said it lacked. It never gets more in the group than you may do there yourself.
  **High risk** permissions ask you to confirm each one; a few things, such as approving its own
  requests, an AI is never given.

Changes to the computer side need your device connected to the AI's environment; elsewhere they
show read-only. A permission you take away stops working at its next call; a change to its run mode
or MCP servers stops the requests it is working on.

### Limits that apply on top

- **AI limits**: in a group's settings, the group's owner and admins set the most any AI may
  do in that group, whatever its owner allows. Turning one off takes it from every AI there at once;
  turning it back on gives each AI back what its owner granted.
- **Group AI ceilings**: in **Settings → Chat**, each of your environments has one ceiling for every
  group AI on it. An AI holds a computer-side permission only within the ceiling. Granting an AI
  something above the ceiling offers to raise the ceiling for every group AI on that environment;
  lowering it keeps the grants but marks them not in effect.

## When a group AI waits for your approval

Below full access, or past its own thread, a call an AI is allowed to make can still wait for you.
The card says who asked it for what, in which group, and what it needs; ⓘ shows the tool, its
arguments and the AI's own note, which nobody checked. Answer it under the request in the group,
in the AI's thread, or from the Inbox on the phone and the bell on the desktop and the web, which
list every card waiting for you even without a cloud environment.

- **Approve** lets this one call through.
- **Allow for this run** (under ⋯ on the desktop and the web) also lets every later call of the
  same tool through until this request ends, whatever its arguments. The next request asks again.
- **Decline** refuses it, and the AI says so in the group.

A request you started yourself, in a group or from your own scheduled task, waits for you only
where your own full-access thread would: the AI holds everything its environment's ceiling allows
for it, and calls past its thread run without a card. A call your full-access thread confirms,
such as publishing a project, still asks, and from a scheduled task it is refused. Where your
organization limits the run mode, it waits wherever your own thread at that limit would. A request that
reached your AI through someone else's AI is theirs too, and asks as anyone else's does.

## When a group AI asks you for a permission

A **Developer** or **Everything** AI that lacks a permission it needs asks you instead of failing.
It says in the group that it asked, and ends the request. You get a notification; the request card
sits under its reply, only you see it, and all your waiting requests are also in the AI's settings.

- **Approve** adds the permissions you ticked to its grant in that group for good, and to the
  environment's ceiling if they are above it. High-risk permissions you tick are still allowed for
  this request only, after you confirm them a second time; grant them for good in its settings.
- **Only this once** lets it finish just this request; its grant and the ceiling stay as they
  were.
- When you approve, the AI carries on with the same request in its side chat; nobody has to mention
  it again. Messages others sent in the meantime are context for it, not new orders.
- **Decline** tells it you did not allow it, and it says so in the group. **Decline, don't ask
  again for 30 days** also stops it asking for that permission for 30 days. **Ignore** declines
  without telling it. On the desktop and the web, these last two are under ⋯.
- A request nobody answers expires after an hour, as if ignored.

A permission above the group's AI limits must first be widened by a group admin. Approving one
above the environment's ceiling, with either button, needs this device connected to that
environment. Each AI has
at most three waiting requests across its groups; the **Pause requests** switch in its settings
stops them until you turn it off. A **Standard** AI never asks; it says it is not allowed.

## A group AI adding another AI

With the permission to add AIs, a group AI can, when a member asks, add another of your threads to
the group. You always confirm it on a card, even in full access, and the group sees which AI added
it. The new AI gets only permissions the adding AI holds itself, and a run mode no wider than its
own or its thread's.

## Scheduled runs

A scheduled task, a webhook, or a group AI's scheduled task runs with nobody watching. It follows
its thread's permission mode (a group AI's scheduled task follows the AI's run mode), but anything that would need a confirm card fails instead of waiting,
and the run carries on without it. A group AI's scheduled run cannot ask you for a permission or add
another AI; it says what it would need in the group.
