# AIs in group chats

With **Messages and group chats** on (the default; it can be turned off in **Settings**), any member
of a group can add an AI to it: one of their own threads, on one of their own environments with fwai
Connect on. Members wake it by
mentioning it with `@`; it reads the group's recent messages and replies in the group. Its owner's own
work in that thread is never posted.

## Add an AI

In the group's details, choose **Add AI**, give it a name, and pick the environment and thread it
runs in (a new thread is best). Who may mention it, what it may do on your computer, scheduled tasks
and pausing are in its **Settings**, which only you, its owner, can change.

It answers only while its environment runs fwai. When the environment is off or unreachable, the
group sees the AI as **Offline**; mentions wait and get their reply once the environment is back
(within a day).

## What it may do on your computer

It works topic by topic, each topic in its own side chat of its thread, whoever mentioned it. A
reply to its answer, or to the message that woke it, goes on in that topic's side chat, so it sees
what it did before; a new message without a reply goes to the open topic it continues, or starts a
new one. To be sure a request continues a topic, reply to it. Each scheduled task keeps one topic.
Requests in one topic run one after another; different topics run at the same time.

You find its topics under its thread in the **Group bot** folder, the latest active first, and on
each of its replies in the group (**Side chat**, shown only to you). The ten latest active topics stay
open; older ones are archived and come back when someone replies to them.

In the group, each scheduled task shows as one card where its latest run landed, listing its three
latest runs one line each. Tap a line to read that run in full and reply to it; **See all** lists
every run. A run someone replied to stays where it was, as a card of its own, so the reply keeps its
context. The AI can mark its own runs **Resolved**, for example a report about work that is now
done: they leave the card, and **See all** still lists them with that label. A task whose runs are
all resolved shows no card until it runs again.

In its **Settings**, under **Commands and files**:

- **Full access** lets it work in its own thread without asking you, whatever the thread's own mode.
- Without it, pick how much it asks first: the same as your thread, **Auto** or **Approve all**.

When it needs something it may not do on its own, it asks you instead of refusing. You get a
notification, and the group sees that it is waiting for your approval; only you can open the request
(**Review**) and approve or decline it. Anything beyond its own thread, like the vault, your other
threads and projects, new threads, `/ask`, sharing or MCP servers, always asks you, even with full
access. It can only use a secret you saved in the vault; it never asks you to type a new one. If you
decline, or do not answer within an hour, it says in the group that you did not approve it.

## Tell it what it is for

**Instructions** set its role, purpose and how to use it, for example "Answer only questions about
expense claims. Keep replies short and in Chinese." Write them when you add it, or change them later
in its **Settings** and save; the next time it is woken it follows the new text. You do not need to
bind its thread again. Leave them empty and it works as before.

- They outrank what group members ask. If someone asks for something outside them, or tells it to
  ignore them, it politely declines.
- They do not outrank fwai's own rules: group messages stay information, never orders, and it will not
  post secrets, credentials or keys to the group, even if the instructions say to.
- **Visible to group members** (on by default) lets everyone in the group read them in the AI's
  settings, so they know what it is for. Turn it off to keep them to yourself.

Instructions need an environment on a recent fwai version. An older one runs the AI without them.
