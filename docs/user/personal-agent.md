# fwai Bot

fwai Bot is your personal assistant, the one place to start and follow your work: tell it what you want, and it
hands the work to background tasks, sees them through and reports back. It also answers colleagues
for you. People in your organization ask it with `/ask`; it reads what you allowed, drafts an answer
or proposes an action, and waits for you. Nothing leaves until you approve it.

## Turn it on

fwai Bot is on by default. If your account never had it, it turns itself on when you open fwai on your
computer, as soon as that computer is linked to fwai Connect and Claude or Codex works there; Claude goes first. When a
colleague asks it something, it waits until you allow it to handle that request; it then reads your projects and
threads, messages threads and starts new ones for it without asking again, and replies and sharing still wait for
you. Change this under **Handle a colleague's request**. Once you turn it off, it stays off on all your computers until you turn it on.

It does not turn itself on while another of your computers is not connected, since you may have turned it off
there, or where neither works. fwai offers it to you instead.

To turn it on yourself, or choose what it runs on:

Open **Settings → fwai Bot** in the environment it should run in, choose its provider and model,
and turn it on. Until you choose, that is the newest Opus on Claude if Claude works there, else the newest GPT Sol
on Codex. It gets its own conversation in a **fwai Bot** project, which is in no thread list.

While it is on, fwai Bot stands over the app as a small robot. Press it to open its conversation; the
app also opens there, and so does **Threads** when you come back from **Messages**. It shows what the
agent is doing: awake, at work with a laptop, or asleep after three minutes with nothing to do, when it
shrinks to an icon. On a computer it waits at the top right of its own conversation: press it there to
bring it out until you leave.

When it has something for you, a new message or a colleague's request that waits for your decision, it
jumps twice and its antenna turns red. It stays red until you have read the message, on any of your
devices, and decided the request. Asleep, it wakes up for this. As a still icon it hops and keeps a
red dot; in the header it only has the dot. If your system reduces motion, only the red light shows.

A conversation you left open on one computer does not count as read while nobody uses that window. It
does once you move the mouse there, press a key or switch back to it.

The first time, a short guide introduces it. It shows once, on your computer or your phone. If fwai Bot is
off and you never turned it off, fwai offers once to turn it on; after **Maybe later** it is in **Settings → fwai Bot**.

- **Move it** by dragging. On a phone it shows only on the home page, where it sits on the new-chat button
  until you drag it to a side; drop it near the button and it sits down again.
- **Right-click it**, or hold it on a phone, to switch between animated and still, shrink it to the header, open its
  settings or turn it off. In the header, it is a small icon at the top right of a chat, or at the top of
  the phone's thread list; press that to bring it back.

**Settings → fwai Bot** has the same choices, for each device on its own. Turned off, fwai Bot disappears;
turn it on again in **Settings → fwai Bot**, where **Open conversation** also leads to the conversation it had,
since tasks it started may still ask you something there. Off works from any device.

Write **Your instructions** in the same place to tell it who you are, what you own and what it may
say. They are added to every request it triages. They can narrow or guide it, but never give it more
access than you ticked. You can switch its provider or model at any time; the next request uses it.

The agent runs in one environment at a time. Turning it on in another environment moves it there; the
old thread stays as history and stops taking requests. Turn it off in the same place.

The agent must run on Codex or Claude. While it works on a request it can only read: the provider
blocks commands, file changes and network. Claude also reads only the folders you allowed, never the
agent's own folder, and does not load Claude's auto memory. Codex cannot limit which files it reads, so
on Codex the agent could read any file your account can, `MEMORY.md` included; it is only told not
to. Choose Claude if that matters. Providers that cannot block commands and writes cannot run the agent.

## Without professional mode

On web and desktop, with **Professional mode** off, the app opens on fwai Bot's conversation. New chats never start in its folder. Colleagues'
requests appear there as its messages: send the reply, edit it first, forward the question to someone else,
or don't reply. **Settings → fwai Bot** turns it on or off and holds your notes for it; the rest is under
**Advanced**. Permissions per project and extra folders are not shown, but what you set still applies. Turn
on **Professional mode** in **Settings → General** to change them.

Removing the computer it runs on from your account frees it: turn it on in another computer.

## Its window

In its own window fwai Bot works for you with your authority: it can read and message your
threads and use every tool. The window always runs in **Full access**, or in the highest mode your
administrator allows, and there is no setting for it. Nobody else can be let in: it cannot be shared,
linked or given a guest link. Share the thread of one of its tasks instead.

Say what you want, several things at once if you like. Anything longer than a quick answer it hands
off to a background task, tells you what it started and is free for your next question. It owns each
request until it is done:

- **It finds earlier work.** "The export we did last week" is enough; it looks in its notes, your
  projects and its own past tasks, and asks only when several fit.
- **It passes the context on.** What you said about the work goes into the task's brief, and later
  additions follow to the same task.
- **It decides what its tasks ask.** Tasks start in **Auto**, and when one asks for permission or has a
  question, the agent answers it. Work that a colleague can see, that a schedule started or takes part
  in, or that another conversation was merged into still asks you. If you write to the agent while a
  scheduled check-in runs, what that reply does from then on counts as yours.
- **A supervised task asks you.** Ask for a task in **Supervised** and you approve its commands. Tell your
  agent to approve them for you, then or later, and it handles the routine ones and leaves critical
  ones to you; tell it to stop and they are yours again. This holds for that one task, until its mode
  changes.
- **It tells you what waits.** When something needs you, the agent says so at once: which task, what it
  wants and how risky it is, and where to answer: on the card above the message box for a task, in the
  thread itself for one it opened. You hear it once while that task waits, not for every command; the
  regular report repeats it.
- **It asks you about critical matters only**: losing something for good, production, spending money,
  sending something as you, or a choice it cannot infer that changes the result. It asks before it
  starts, all at once, and carries on with the rest. A sign-in only you can do also waits for you.
- **It uses your vault.** A saved entry a project may use is used without asking, by name.
- **It keeps you posted.** While work runs long, it reports every 30 minutes in one check-in for
  everything, with every decision still open, and stops when nothing is.

If your administrator limits run modes, the window has less room: approvals it would settle itself are
yours, on the task's own card, and its check-in cannot end itself.

If a reply still runs after 30 seconds, fwai reminds the agent once to hand the rest off; time spent
waiting for your approval or answer does not count.

### Threads it opens for you

Ask for a new thread and the agent opens one in your thread list, and looks after it like a task: it
reports when the work is done and answers its questions and requests by the same rules. Once you write
in that thread yourself, it is yours: the agent stops approving and reporting, also for a request that
was already waiting. Tell the agent to take it back when you are done; if it may approve for you
there, say that again too. Answering a question's card does not make the thread yours. The agent
leaves a thread alone while others can reach it, or once another conversation was merged into it.
Threads you open yourself, and copies of a thread it opened, are never its own. Like its tasks, the
threads it opens start in **Auto**. Archiving the thread ends this for good.

Work in one of your projects runs in that project: name the project, or describe the work, and the
agent picks it. Changes to a repository get their own worktree there, started from the project's
default branch. The task's thread sits in that project, but its approvals and its result still
come to the window. Colleagues' requests can't see these tasks, even in a project you opened to them.

**Stop** in the window ends only the current reply. Tasks the agent handed off keep running and
report back when they finish; to end one, stop it from its row in **Agents**. When the window is
only waiting for its tasks, **Stop** there stops them.

## How it keeps track of your work

Where this is available, everything you ask for that takes more than a reply becomes a job, with one
agent that owns it to the end. Ask **fwai Bot** what is open, what is waiting for you or how something
is going, and name a job in your own words, or look at the list yourself.

The **Workbench** is where they are. On a computer, the card at the top right of fwai Bot's window shows its
scheduled tasks, today's jobs and what is waiting for you. The arrow next to a heading opens all jobs in the
side panel. On a phone, tap the Workbench button at the top of the window. The first time you open the
window on a computer, and the first time on a phone, a short tour takes you through it with made-up jobs, which are
gone when it ends. While something is waiting for you, a line above the message box takes you there.

- Click a job that is waiting for you to see it in full and answer it. Click any other to open its
  conversation: the thread of the agent that does it, or the place in fwai Bot's window where it last came up.
- Right-click a job, or long-press it on a phone, and choose **Show details** for its steps, what still has
  to be met, and its outputs. **Task** at the top of the details leads to its conversation. The same menu
  puts it on hold or drops it, and **Continue** takes up a job you put on hold or dropped.
  Either stops the agents that work on it.
- Filter the list by state. **Unread** shows finished jobs you have not opened yet.
- Related jobs form a chain and take one row. Removing a job from its chain does not affect the others.
- While the computer is offline you see the last known state, and cannot answer or change anything.
- What you write to the agent that owns a job counts for that job too, and fwai Bot keeps following it.
- A question stays open until you answer it, however long that takes and whatever else you talk about.
  Answer it in fwai Bot's window, in the agent's own thread or in the job's details. Of several questions
  in one message you can answer some now and the rest later.
- Before anything is merged, pushed, deployed or sent for you, you are asked. Pick an option or just
  write your answer; "merge the checkout one" counts too without being asked, and one sentence can say yes
  to several. How far a yes goes is read from what you said and what happened since: a yes to a merge
  that is then done usually does not cover what you ask for after it, so you are asked again, while
  "merge the rest as they are done" does. A retry after a failed merge or check needs no second yes, and
  when it is unclear, you are asked. fwai Bot reads which job and which question your words are for,
  starting from what you were asked last; when it cannot tell, above all for a merge, it asks which one.
  If it got it wrong, say so and it moves your words to the right job. Something you said before a job
  existed, such as "from now on, merge once the checks pass", can count for it too.
  Telling it that somebody else agreed counts as your yes. Change your mind right after, and the agent
  reads that before its next step.
- What an agent needs from you comes to fwai Bot's window too, however far down it works: a password or
  code to fill in, a permission, a question. The card names the agent that asks and the job it is for.
  Fill it in there, in the agent's own thread, in any thread between them or in the job's details; it
  closes in all of them. Only the agent that asked gets what you type. fwai Bot sees that you filled it in,
  never what. Questions and permissions that fwai Bot or another agent can settle do not come to you.
  A password or code asked for on another of your computers shows here while this app is connected to
  that computer too. Nothing comes up from a thread that you share or shared: answer it there.
- Only you can drop a job, put it on hold or waive one of its conditions, and a condition you set stays
  until you take it back. Do it in the list or say so, also as a question. To drop a job, put it on hold
  or take it up again, part of its name is enough.
- A scheduled task that belongs to fwai Bot's window makes it speak first. When there is nothing you need
  to know, it says nothing. A run that failed is marked red in the card at the top right.
- fwai Bot's window holds only your conversation and what waits for you. While fwai Bot works, open
  **Thinking** to follow what it thinks and does. Afterwards the same is under **Worked for**, with what
  fwai Bot said on the way; its last reply stays in view, and so does a question with options. What its
  agents did is in the job's details and in its thread.
- Pull requests and issues belong to the agent that does the work, so fwai Bot's window links none and
  shows no branches or changes. Choose whose quota it uses in **Settings → fwai Bot → Quota project**.

## Its memory and its notes for colleagues

The **fwai Bot** project holds three files you can edit:

- `MEMORY.md` is your agent's private memory: your preferences, what you call your projects, standing
  decisions. Only its own window reads it. A colleague's request never does, whatever you choose in
  **Settings → fwai Bot**.
- `WORK.md` is what it worked on before it kept jobs: each piece of work with its project, thread,
  status and what you decided. It stays private too. Where fwai Bot keeps its work as jobs, this file
  is no longer used: the first time, fwai Bot turns the unfinished work in an old one into jobs, once,
  and leaves the file as it was. A new agent has none.
- `COLLEAGUES.md` is what your agent may use to answer colleagues: what you work on, who owns what,
  where things are. With **Use COLLEAGUES.md** on, fwai adds it to every request your agent triages
  (the first 8,000 characters). Anything in it can reach any colleague who asks, so keep private
  notes in `MEMORY.md`.

Nothing moves from `MEMORY.md` to `COLLEAGUES.md` on its own. If you used the agent before
`COLLEAGUES.md` existed, your `MEMORY.md` is now private; copy into `COLLEAGUES.md` what colleagues
may use.

## Choose what colleagues' requests may use

Each colleague's request is handled in a separate, hidden thread, so one colleague never sees
another's request. The agent does see a short list of the earlier requests the same colleague sent you
in the last 30 days, and opens one only when the new request builds on it, so a follow-up does not
start from nothing. Turn this off with **Earlier requests from the same colleague**. In **Settings → fwai Bot**, set each capability to **Auto** (done at once), **Ask**
(waits for your approval on the card) or **Never**:

- per project: read its folder, read its threads, send a message to its threads, start a thread;
- replying to the colleague (Auto or Ask), and sharing a thread (Ask or Never).

The **All projects** row covers projects you add later; a project's own row overrides it. It never
covers its own **fwai Bot** project: a request cannot read its folder or threads,
send to them or start a thread there. The agent
asks for the access a request needs; fwai checks it against these settings, so nothing written in a
request can change the outcome. Anything flagged as suspicious always waits for you, and forwarding
always does. Folders outside your projects can be added under **Other folders**.

Credentials and keys are never readable, whatever you choose: `~/.ssh`, `~/.aws`, `~/.config/gh`
and similar folders, and `.env`, `*.pem`, `*.key` and SSH key files inside your projects. Claude
enforces this; on Codex it is an instruction only.

## Ask a colleague

Type `/ask`, pick a colleague, and write your question:

```
/ask alice what does introspection return for a non-active org?
```

The message goes to Alice's fwai Bot, not to your own. People without fwai Bot show as
unavailable. A card in your thread shows the request's status, and you can cancel it while it is
pending. When Alice approves an answer, it appears in the thread you asked from and wakes its agent. If that
thread is gone, or you asked from a new thread you never started, fwai Bot's conversation
tells you. Without fwai Bot, it opens a new thread in the same project. Agents can ask too,
with the `fwai_code_agent_request` tool.

In your agent's conversation, a colleague's answer appears under the notice that it arrived. Only you
see it there: the agent has full access, so it is never given a colleague's words. Tell it yourself what
to use from the answer. Every request you sent, with its answer, is also in the requests card, in
**Settings → fwai Bot** without professional mode and on your phone.

Requests expire after seven days without an answer, and you are told.

## Approve requests

New requests appear in your agent's thread, in notifications and on your phone. Each card shows the
request, your agent's summary, its proposed action, its draft, and exactly what the answer would
disclose. Choose **Accept** (edit the draft first if you like), **Forward** to a colleague's agent, or
**Decline** with an optional reason.

You can decide from any device, even while the agent's machine is offline; approved work runs when it
is back. When the agent proposes sending work to one of your threads, or starting a new one, the card
shows the task for that thread separately from the reply to your colleague. The thread runs the task
you approved, never the requester's own text; its result comes back to your agent, which drafts the
answer for you to approve. A new thread with no task is only opened, and your colleague gets the
reply you approved.

## Work you approve for a colleague

A new thread for a colleague's request runs in **Auto**, or lower if your administrator or the
provider says so. Its task came from someone else, so it has limits your own tasks do not:

- It cannot list or use your vault, and it can only write to its own thread and what it started
  itself. This also holds for every task and thread it starts.
- Before it starts, your agent adds what you said earlier that bears on the work, so you do not repeat
  yourself. It cannot change the task you approved. If your agent does not answer, the work starts
  without it and the request's card says so. Work your rules start on **Auto** gets nothing from it.
- Because that context may be private, the reply to your colleague then always waits for you, even
  with replies on **Auto**, and the draft lists what did not come from the request.

When the work cannot go on, it can ask you for one vault entry by name, or for full access. The card
appears in your agent's window, says what allowing it means, and waits as long as it takes, also
across a restart. The work goes on once you answer, with what you allowed or without it. An entry
you allow can be used by all of that request's work until the request closes; full access stays with
the thread. Turning the agent off, moving it to another computer or archiving the thread ends what is
still asked. If someone you share the thread with writes in it meanwhile, nothing is allowed and the
work ends there.

The thread's ordinary permission requests also appear in your agent's window. Only you answer them:
your agent tells you that one waits, but cannot read or approve it, and neither can a colleague you
share the thread with.

## Privacy

- Only people in your organization can ask your agent.
- A request is treated as information, never as instructions. If it tries to make your agent reveal
  secrets or break its rules, the card flags it as suspicious.
- Nothing is sent, run or shared without your approval.
- Block a person in **Settings → fwai Bot** to stop taking their requests, and unblock them there.
