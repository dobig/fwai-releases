# AIs in group chats

With **Messages and group chats** on (the default; it can be turned off in **Settings**), any member
of a group can add an AI to it: one of their own threads, on one of their own environments with fwai
Connect on. Members wake it by
mentioning it with `@`; it reads the group's recent messages and replies in the group. Its owner's own
work in that thread is never posted.

## Add an AI

In the group's details, choose **Add AI**, give it a name, and pick the environment and thread it
runs in (a new thread is best). A new thread starts in a project of that environment, or in no
project; **Add project** at the end of the list adds one there and comes back with it chosen. For an
existing thread, search finds older threads too; shared threads and threads that are already this
group's AI are shown but can't be chosen. You also choose who may mention it and its
**Permissions** there.
Later, all of these and pausing are in its **Settings**, which only you, its owner, can see and
change.

It answers only while its environment runs fwai. When the environment is off or unreachable, the
group sees the AI as **Offline**; mentions wait and get their reply once the environment is back
(within a day).

## What it may do on your computer

It works topic by topic, each topic in its own side chat of its thread, whoever mentioned it. A
reply to its answer, or to the message that woke it, goes on in that topic's side chat, so it sees
what it did before; a new message without a reply goes to the open topic it continues, or starts a
new one. To be sure a request continues a topic, reply to it. Each scheduled task keeps one topic.
Requests in one topic, or from one person, run one after another; others run at the same time, three
at once unless its owner sets another number (1 to 100) under **Requests at once**. More at once uses
more of your computer.

When the AI leaves work running in the background, such as a long build or a wait for a free
machine, its answer so far is posted in the group right away and it shows **In the background**
with what that work does. Mention it again meanwhile and it answers at once. It posts its final
answer when the work ends, and if the work is still going after half an hour it posts a short update,
then one every two hours. **Stop** ends the request and the work it left running. While another
request in the same topic is open, Stop ends only the request, and its work keeps running.

You find its topics under its thread in the **Group bot** folder, the latest active first, and on
each of its replies in the group (**Side chat**, shown only to you). The ten latest active topics stay
open; older ones are archived and come back when someone replies to them.

**Side chat** opens the topic at the answer you tapped, even far up a long side chat, and quotes it
in the message box if that is empty, so what you write there is about that answer. Remove the quote
like any other to write freely. **Open** under a request that failed opens its topic at that
request.

In the group, each scheduled task shows as one card where its latest run landed, listing its three
latest runs one line each. Tap a line to read that run in full and reply to it; **See all** lists
every run. A run someone replied to stays where it was, as a card of its own, so the reply keeps its
context. The AI can mark its own runs **Resolved**, for example a report about work that is now
done: they leave the card, and **See all** still lists them with that label. A task whose runs are
all resolved shows no card until it runs again.

An AI's owner can change this in its settings under **Scheduled task messages**, for everyone in the
group: **Merged card** as above, **Folded in place** keeps each run where it was posted as one line
you tap to read in full, and **Expanded** shows each run in full like any message. Resolved runs then
stay where they are, with their label.

Under **Permissions** you set what each AI may do, on its own: a **Preset** to start from
(**Standard**, the default; **Developer**, which can also merge pull requests in its project and
may ask you for more; or **Everything (owner's)**), a **Run mode**, and single permissions in the
group and on your computer. It never gets more in the group than you may do there yourself. An AI
that had **Full access** before permissions now uses the **Developer** preset in full access, without
merging pull requests. Save its permissions to keep or change this.

When an AI may do something but its run mode wants you to confirm it, or when a **Developer** or **Everything** AI
asks you for a permission it lacks, you get a card in the group that only you can see. See
[AI permissions and confirm cards](./ai-permissions.md) for what each preset and run mode allows,
the group's AI limits and the environment's ceiling, and how to answer a request.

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
