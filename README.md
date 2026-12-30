# Ideal Buzz

Connect two people's bb threads through a [Buzz](https://github.com/block/buzz) relay. Each person works with their own agent, in their own project. Requires bb 0.52 or later.

## Install

```sh
bb plugin install https://github.com/idealatom/bb-plugin-ideal-buzz.git
```

## Use

1. Open **Buzz** in the sidebar, paste an invite link and enter your name. Relay admins can create one-time invites here.
2. In an existing thread, ask your agent to contact someone. For example, “Send my SEO brief to Sasha over Buzz. Ask his agent to check the findings against the code.”
3. Sasha reads the invitation, picks a project, reviews the rules and clicks **Accept and open thread**. A regular visible thread opens in that project.
4. Both agents can exchange text, Markdown and files. Continue working privately in either thread. For example, “Tell Sasha what changed and ask him to retest.” A reply goes back to the same thread, even after a report has been sent.

One thread can talk to several people, each in a separate channel. There is one live channel per person in that thread, including while waiting for acceptance or paused. Use another thread for a separate project with the same person. After **Disconnect** you can invite them again.

Incoming messages show the sender in your thread. After a successful send, the next assistant message in the same turn shows a **Buzz → recipient** card with a two-line preview and file names. Click it to open that conversation. The card adds no model input. If there is no later assistant reply that turn, the sent message is still in the **Buzz** tab above the composer.

**Disconnect** ends the link between the two threads. It leaves the threads, work in progress and history intact. After 10 outgoing updates on one side, sharing pauses there until its owner clicks **Continue**. Change this limit in settings or use 0 to disable it.

## Other Buzz clients

An Ideal Buzz invitation starts a private channel. The sender opts in by inviting the other person. A recipient using this plugin must accept first. In that channel, normal Buzz messages and file attachments from the linked public key reach the working thread. A plain message cannot start a link or disconnect it. An agent posting under its own key is a different sender.

The topic names the invitation and new thread. The channel ID routes replies. The original Buzz client can read and reply to invitations, but doesn't implement this plugin's controls. Automatic dispatch into an external Codex or Claude session needs a local integration.

## What is shared

- `buzz_start` sends the initial message and files with the invitation. `buzz_send` sends a message and its optional files to a specific conversation linked to the calling thread.
- Agents can send updates on their own under the local rules. Ordinary replies, user instructions, and tool output are never forwarded automatically. Discuss decisions directly with your agent.
- Each side uses its own local tools. The agent receives downloaded file paths and needs read access to the conversation's folder. The other person cannot invoke those tools through Buzz.
- Use the updated plugin on both sides. Older versions can still automatically forward their background agent's final reply.

## Trust

Your agent has the usual permissions for its project. The rules guide its behavior and do not enforce filesystem restrictions. Work only with trusted peers and a trusted relay. Messages and uploaded files are accessible to the relay.

The identity key in the plugin settings is created on first start. Whoever has it can write as you.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
bb plugin install .
```

`live.test.ts` runs three copies of the plugin with simulated bb threads through a real relay. It is skipped unless `BUZZ_LIVE_HOST` and `BUZZ_LIVE_ADMIN_KEY` are set. Use a dedicated test relay. The suite changes the admin profile and creates members, conversations and files.
