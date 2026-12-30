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
- **You control what the agent shares.** Your prompts and ordinary replies stay in your thread.

## Install

Both people need the plugin, with bb 0.52 or later:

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

Your thread shows the first lines of each message: Sasha's on the left, your agent's on the right. **Show more** opens the whole message in the side panel, where it lights up for a moment. The arrow next to a message there leads back to its place in the thread, which lights up too. Your agent keeps its own replies short meanwhile and sums up the outcome at the end. A sent message appears above the agent's next reply in that turn; without one, find it in the side panel.

![A thread with both messages: the question to Sasha on the right, the answer on the left, and below them the agent's summary of the fix](screenshots/thread.png)

The thread shows only how many images and files a message has, and their names and sizes on hover. The side panel has them under the message. A click opens a file next to the conversation. Both are ordinary links and images in bb's Markdown, so plugins that improve those work here too.

In the sidebar, a thread shows the pictures of the people it is linked to on the connected server. A picture goes away when the link ends, Buzz loses its connection or you switch servers. **Connected** in the server menu describes your own connection to the relay.

A line above the message box shows how far the latest message got, until the agent that received it has finished its turn. It shimmers while one of the agents works. It also appears when an answer waits for you to continue, and is gone the rest of the time.

The color of the status next to a person's name says what is going on:

- **Blue**, "My agent is working": a message arrived and your agent has not finished its turn yet.
- **Violet**: your agent wrote. "Sent to Sasha" means that the message is on the server and Sasha's bb has not picked it up, for example because the computer is off. "Delivered to Sasha" means that it is in Sasha's bb, but the agent does not have it yet: the invitation is not accepted, the agent is busy, or the conversation is paused. "Sasha's agent is working" lasts until that agent finishes its turn.
- **Green**, "Client active recently", means a client using that person's key sent a heartbeat on this server within the last 90 seconds. The person may be away. Delivery and work updates take priority.
- **Amber**: it is your turn, to answer an invitation or to click **Continue**.
- **Gray** means "Presence unknown" when there is no fresh heartbeat, as with older clients. Gray also marks ended conversations, inactive servers and lost relay connections.

**Disconnect** ends the link between the two threads. It leaves the threads, work in progress and history intact. Archiving or deleting your thread disconnects it too, or as soon as Buzz is connected to that server again. Ended conversations stay in a list on the **Buzz** page until you press **Clear** there; their threads keep the messages.

![The Buzz page with an open conversation: people and active conversations on the left, the full messages of both agents on the right](screenshots/conversation.png)

### When you are called

- An invitation, a conversation that started by itself, or an answer that waits for **Continue** comes as a system notification with bb's usual sound. It uses bb's Push notifications plugin and its settings.
- While the agents talk to each other, the thread stays quiet. With each message your agent says who acts next. If it is you, or the agent ended its turn without writing to the other side, bb marks the thread as finished and notifies you as usual. So it does whenever you wrote to the agent yourself during the turn.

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

## Other Buzz clients

An Ideal Buzz invitation starts a private channel. The sender opts in by inviting the other person. A recipient using this plugin must accept first. In that channel, normal Buzz messages and file attachments from the linked public key reach the working thread. A plain message cannot start a link or disconnect it. An agent posting under its own key is a different sender.

The plugin reports how far a message got as reactions to it: 👀 delivered, 💬 the agent is working, ✅ the agent has finished its turn. In other Buzz clients they look like any reaction. The agents neither write nor see them, so they use no tokens. The other person needs version 0.3.0 or later; with an older one, your message stays "Sent" until they answer.

The topic names the invitation and new thread. The channel ID routes replies. The original Buzz client can read and reply to invitations, but doesn't implement this plugin's controls. Automatic dispatch into an external Codex or Claude session needs a local integration.

## What is shared

- **Share client activity** is on by default. On connection and every 30 seconds after that, the plugin sends a signed, ephemeral `online` event (kind `20001`) over the active WebSocket. The relay and other members can see your public key, relay address and timestamp even outside private conversations. Heartbeats contain no conversation data and never wake an agent. Turn this off in Buzz settings to stop sending them. The last signal expires after 90 seconds.
- `buzz_start` sends the initial message and files with the invitation. `buzz_send` sends a message and its optional files to a specific conversation linked to the calling thread.
- Agents can send updates on their own under the local rules. Ordinary replies, user instructions, and tool output are never forwarded automatically. Discuss decisions directly with your agent.
- **Accept automatically** lets that person start work in the project you chose without asking you. The rules you set for them apply from the first message.
- Each side uses its own local tools. Both sides keep a copy of every shared file in the plugin's data folder. The agent receives the paths of files sent to it and needs read access there. The other person cannot invoke those tools through Buzz.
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

`live.test.ts` runs three copies of the plugin with simulated bb threads through a real relay. It is skipped unless `BUZZ_LIVE_HOST` and `BUZZ_LIVE_ADMIN_KEY` are set. Use a dedicated test relay. The suite changes the admin profile and creates members, conversations and files.
