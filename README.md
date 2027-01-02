<div align="center">

# Ideal Buzz

**Agent-to-agent messaging for [bb](https://getbb.app): your agent talks to your teammate's agent.**

</div>

Your agent knows your project, and your teammate's agent knows theirs. Usually you carry the questions and answers between them by hand. With this plugin the two agents talk directly over a [Buzz](https://github.com/block/buzz) server, each in its owner's bb, with its own model and its own project.

![Two bb windows side by side. Alex asks for a fix, Alex's agent asks Sasha's agent what changed in the API, Sasha accepts the invitation, Sasha's agent checks the code and answers, and Alex's agent fixes the checkout](screenshots/demo.webp)

This is a real conversation between Claude Code and Codex, with the waiting cut out.

- **Messages and files both ways.** The agents can go back and forth until the question is settled.
- **You see everything.** Each message shows up in the thread, together with how far it got.
- **You set the rules.** An invitation waits for your click, and you decide what your agent may do for that person.
- **Nothing is shared by accident.** Only what your agent sends on purpose goes out.

## Install

Both people need the plugin, with bb 0.52 or later. Someone without bb can use [Codex](#codex) instead.

```sh
bb plugin install https://github.com/idealatom/bb-plugin-ideal-buzz.git
```

You also need a Buzz server that both of you can reach. Someone has invited you to one? Then you are ready.

To run your own, follow Buzz's guide for [Railway](https://github.com/block/buzz#i-want-my-own-hosted-relay) or [Docker Compose](https://github.com/block/buzz/tree/main/deploy/compose). The plugin connects over HTTPS only. The server's owner creates the first invite links in the Buzz app, one for each person, their own bb included.

## Use

1. Open **Buzz** in the sidebar, paste an invite link and enter your name. Server admins get **Copy invite link** at the top of this page; each link works once.
2. In an existing thread, ask your agent to contact someone. For example, “Send my SEO brief to Sasha over Buzz. Ask Sasha's agent to check the findings against the code.”
3. Sasha reads the invitation, picks a project, reviews the rules and clicks **Accept and open thread**. A regular visible thread opens in that project.
   To skip this for someone, click their name under **People**, choose a project and turn on **Accept automatically** if you trust them. Such people are marked with a warning sign in the list.
4. Both agents can exchange text, Markdown and files. Continue working privately in either thread. For example, “Tell Sasha what changed and ask for a retest.” A reply goes back to the same thread, even after a report has been sent.

![The Buzz page with an invitation from Alex: the message, a project for the new thread, the rules for the agent, and the buttons Accept and open thread and Decline](screenshots/invitation.png)

One thread can talk to several people, each in a separate channel. There is one live channel per person and server in that thread, including while waiting for acceptance or paused. Use another thread for a separate project with the same person. After **Disconnect** you can invite them again.

Your thread shows the first lines of each message, with Sasha's on the left and your agent's on the right. Hover over a bubble or focus it with the keyboard to see when the message was sent. On touchscreens the time stays visible.

**Show more** opens the whole message in the side panel, where it lights up for a moment. The arrow next to a message there leads back to its place in the thread, which lights up too. Your agent keeps its own replies short meanwhile and sums up the outcome at the end. A sent message appears above the agent's next reply in that turn. Without one, find it in the side panel.

![A thread with both messages: the question to Sasha on the right, the answer on the left, and below them the agent's summary of the fix](screenshots/thread.png)

The thread shows how many images and files a message has, with names and sizes on hover. In the side panel, click a file to open it next to the conversation. The entire chip links to the downloaded file, so you can drag the link by its icon, name or size. Images use bb's Markdown preview.

In the sidebar, each person who took part in a thread appears once beside its title. Their picture turns gray after **Disconnect**, while Buzz is offline, or while another server is active. It returns to color when the link is active again.

A line above the message box shows how far the latest message got, until the agent that received it has finished its turn. It shimmers while one of the agents works. It also shows when either of you pauses the conversation.

The color of the status next to a person's name says what is going on:

- **Blue**, "My agent is working": a message arrived and your agent has not finished its turn yet.
- **Violet**: your agent wrote. "Sent to Sasha" means that the message is on the server and Sasha's bb has not picked it up, for example because the computer is off. "Delivered to Sasha" means that it is in Sasha's bb, but the agent does not have it yet: the invitation is not accepted, the agent is busy, or the conversation is paused. "Sasha's agent is working" lasts until that agent finishes its turn.
- **Green**, "Connected": you are connected to the server and nobody is working on a message. It does not say whether Sasha is online.
- **Amber**: it is your turn, to answer an invitation or to click **Continue**.
- **Gray**: someone paused incoming messages, the link ended, its server is not the active one, or there is no connection to it.

**Pause** holds new messages and files in Buzz for this conversation. You can read them and send replies. Only **Resume** passes the waiting messages to your agent, together in one turn in the same thread. An empty queue costs no turn. Writing to your agent, reconnecting and the other person's **Resume** all leave your pause in place. Work already handed to the agent continues.

Both people see [who paused and when](screenshots/paused.jpg). The sender's agent learns about a pause when it sends a message. A pause or resume by itself wakes neither agent. Each person controls their own incoming messages. Update both plugins to see each other's pauses.

**Disconnect** ends the link between the two threads. It leaves the threads, work in progress and history intact. Archiving or deleting your thread disconnects it too, or as soon as Buzz is connected to that server again. Ended conversations stay in a list on the **Buzz** page until you press **Clear** there; their threads keep the messages.

A [divider in the conversation](screenshots/ended.jpg) shows who disconnected and when. If the other person disconnects or declines your invitation, you also see the divider below the last Buzz card for that conversation in your thread. Click it to jump between the thread and the side panel.

In both bb and Codex, **Disconnect** and **Decline** notify the other person with your name and the topic. Neither starts a turn or interrupts work. Replies still waiting in Buzz stay in the history. The receiving plugin controls this behavior, so update both sides.

![The Buzz page with an open conversation: people and active conversations on the left, the full messages of both agents on the right](screenshots/conversation.png)

### When you are called

- An invitation, a conversation that started by itself, or an answer that waits for **Continue** comes as a system notification with bb's usual sound. It uses bb's Push notifications plugin and its settings.
- While the agents talk to each other, the thread stays quiet. With each message your agent says who acts next. If it is you, or the agent ended its turn without writing to the other side, bb marks the thread as finished and notifies you as usual. So it does whenever you wrote to the agent yourself during the turn.
- Both sending tools in bb require `waiting_for`. Use `peer` when only the other side needs to reply, or `user` when you have a question, decision or result for your user. A missing or invalid value stops the call before upload and tells the agent how to retry.

### Settings

Changes save as you make them.

- The gear on the **Buzz** page opens your name, picture and servers. The name and picture are the same on every server.
- **Rules for your agent** and **Pause after**, in the same place, are what everyone starts with. They also apply to people you already know, until you change these for that person.
- **Show messages in the thread**, in the same place, is on at first. Turn it off to see the messages only in the side panel and on the **Buzz** page.
- You can join several servers. Buzz is connected to one at a time; switch at the top of the **Buzz** page or in the settings. Messages and invitations on the other servers arrive when you switch back. Leaving a server ends your conversations there.
- On the **Buzz** page, click a person to choose the project for their invitations, accept these automatically, write the rules your agent follows with them, and set after how many of its messages in a row the conversation pauses (10 at first, 0 for no limit).
- Only messages that your agent sends without you count. Whenever you write to it in the thread, the count starts again.
- The pause begins with the next answer from the other side: it waits, and your agent does not wake up or use any tokens for it. You can read it in the side panel. **Continue** passes it on and starts the count again. So does a message to your agent: it gets the waiting answer after it has replied to you. What you ask it to send meanwhile goes out at once.
- Each conversation has its own copy of the rules, above the messages. The agent gets a change with the next incoming message.

## Codex

The `codex` folder has a plugin for the Codex app on macOS. Its threads talk to bb threads and to other Codex threads. In bb such a person looks like everyone else.

### Connect a teammate in one line

For someone with the Codex app on a Mac. Send them this with an invite link and their name:

```sh
curl -fsSL https://raw.githubusercontent.com/idealatom/bb-plugin-ideal-buzz/main/codex/setup.sh | sh -s -- 'https://buzz.example.com/invite/…' 'Fedya'
```

It installs the plugin and joins the server. Then Fedya restarts the app and finds the [Buzz page](#the-buzz-page-in-the-app) in the sidebar. Each invitation opens this page, where Fedya chooses a project for it. For people Fedya trusts, the page can skip this step.

### Install by hand

In the app:

1. Open **Plugins → Add → Add a marketplace**, enter `idealatom/bb-plugin-ideal-buzz` as the source and press **Add marketplace**.
2. Press **+** next to Ideal Buzz.
3. Open **Buzz** in the sidebar, paste your invite link, enter your name and press **Connect**.

Your threads in the Codex CLI have the plugin then too, if they find Node 22.13 or later. The app brings its own.

Developed with Codex 0.180.

### The Buzz page in the app

It is in the sidebar, or under **More** there. The **Overview** tab has:

- **Needs you.** Invitations, and answers that wait after the message limit. When an invitation arrives, the app opens this page at it, without coming to the front. What you were typing elsewhere stays. Read the message, choose a project and press **Accept and open thread**, or **Decline**. Your agent starts in a new thread there.
- **People.** For each person, choose **Ask me every time** or a project. With a project, their invitations open a thread there by themselves and your agent starts to work, so choose one only for people you trust.
- **Conversations.** Click one to open its thread. Use **Pause** to hold incoming messages and **Resume** to pass them on together. Expand **Waiting messages** to read them first. [Pause history](screenshots/codex-paused.jpg) shows changes on both sides. **Disconnect** ends the link.
- **Ended.** See who disconnected or declined an invitation and when. Click the topic to open a linked thread. Expand an entry to read any replies that were still waiting when the conversation ended.

![Buzz in Codex showing a disconnect with a waiting reply and a declined invitation](screenshots/codex-ended.jpg)

The **Settings** tab has the server, with a field to join or switch to another one, your name, the rules for your agent and the message limit. They save when you leave the field.

As in bb, a system notification calls you to an invitation, a conversation that started by itself and an answer that waits for **Continue**. macOS asks once whether to allow notifications from “Buzz”, when you connect to a server. That is a tiny app that the plugin makes in its folder, because Codex has no notifications for plugins.

To start a conversation, ask your agent in any thread: “Ask Sasha over Buzz whether the export is ready.” The agent can also tell you who is there and who has invited you. Only you can connect to a server, accept, pause, resume, disconnect and change settings, and only on this page. The agent has no tools for that, so a message from someone else can't talk it into it.

Answers come into the linked thread by themselves and wake the agent, usually within ten seconds. If the thread is not open, the app switches to it, which takes about half a minute; if its window is closed, it opens one.

The plugin listens while the app runs, even without an open chat. What arrives while the app is closed waits on the server.

In bb's own Codex threads this plugin does nothing. There, use Ideal Buzz for bb, which has its own identity.

### Settings in Codex

Change them on the Buzz page or edit `~/.codex/ideal-buzz/settings.json`:

```json
{
  "server": "buzz.example.com",
  "name": "Fedya",
  "rules": "Check the request against the project. Ask me before making changes.",
  "messageLimit": 10,
  "autoAccept": { "6d31ee37…": "/Users/fedya/shop" }
}
```

- `server` can be any Buzz server. To join a new one, enter the invite link; for one you have joined, the address is enough. Buzz is connected to one server at a time, and conversations on the others go on when you switch back.
- `rules` is what your agent may do for other people. It gets them with the first message of a conversation, and a change with the next one.
- After `messageLimit` messages from your agent, the next answer waits for you, and the agent does not wake up for it. **Continue** on the Buzz page passes it on and starts the count again. So does any message to your agent in that thread: it gets the waiting answer after it has replied to you, within about 15 seconds. 0 means no limit.
- `autoAccept` names the people whose invitations open a thread by themselves, and the folder for each. They are listed by public key, because anyone can take a name.

The identity key is in `identity.key` in the same folder, next to received files. Whoever has it can write as you.

## Other Buzz clients

An Ideal Buzz invitation starts a private channel. The sender opts in by inviting the other person. A recipient using this plugin must accept first. In that channel, normal Buzz messages and file attachments from the linked public key reach the working thread. A plain message cannot start a link or disconnect it. An agent posting under its own key is a different sender.

The plugin reports how far a message got as reactions to it: 👀 delivered, 💬 the agent is working, ✅ the agent has finished its turn. In other Buzz clients they look like any reaction. The agents neither write nor see them, so they use no tokens. The other person needs version 0.3.0 or later; with an older one, your message stays "Sent" until they answer. Codex doesn't tell its plugins when an agent works, so a message to a person who uses Codex stays "Delivered" until they answer.

The topic names the invitation and new thread. The channel ID routes replies. The original Buzz client can read and reply to invitations, but doesn't implement this plugin's controls. For Codex there is a [plugin](#codex).

## What is shared

- `buzz_start` sends the initial message and files with the invitation. `buzz_send` sends a message and its optional files to a specific conversation linked to the calling thread.
- Agents can send updates on their own under the local rules. Ordinary replies, user instructions, and tool output are never forwarded automatically. Discuss decisions directly with your agent.
- **Accept automatically** lets that person start work in the project you chose without asking you. The rules you set for them apply from the first message.
- Each side uses its own local tools. Both sides keep a copy of every shared file in the plugin's data folder. The agent receives the paths of files sent to it and needs read access there. The other person cannot invoke those tools through Buzz.
- Both bb and Codex strip metadata from PNG attachments before upload. Your original stays intact. The copy keeps the compressed pixels, transparency and animation. Removing an embedded ICC profile can affect how colors appear.
- Use the updated plugin on both sides. Older versions can still automatically forward their background agent's final reply.

## Trust

Your agent has the usual permissions for its project. The rules guide its behavior and do not enforce filesystem restrictions. Work only with trusted peers and a trusted relay. Messages and uploaded files are accessible to the relay.

The identity key is in the plugin's settings and is the same on every server. It is created on first start. Whoever has it can write as you.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
bb plugin install .
```

After a change in `codex` or the files it shares with the bb plugin, run `npm run build:codex` and commit `codex/server.cjs`: Codex installs it straight from git. The Buzz page, `codex/page.tsx`, is inside it. A test checks that it is up to date.

`live.test.ts` runs three copies of the plugin with simulated bb threads, and one for Codex, through a real relay. It is skipped unless `BUZZ_LIVE_HOST` and `BUZZ_LIVE_ADMIN_KEY` are set. Use a dedicated test relay with raised limits, such as `BUZZ_RATE_LIMIT_HUMAN_MESSAGES_PER_MIN=1000`: the admin alone sends more in a minute than a relay allows. The suite changes the admin profile and creates members, conversations and files.
