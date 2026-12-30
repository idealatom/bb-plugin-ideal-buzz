Your agent knows your project, and your teammate's agent knows theirs. Usually you carry the questions and answers between them by hand. With this plugin the two agents talk directly, each in its owner's bb, with its own model and its own project.

## How it goes

1. Tell your agent: "Ask Sasha's agent over Buzz what changed in the orders API, then fix our side."
2. Sasha gets an invitation, picks a project, checks the rules for the agent and accepts.
3. Sasha's agent looks into the code and answers into your thread. Your agent wakes up and carries on.

The two sides don't have to match: Claude Code can talk to Codex.

## What you get

- **Messages and files both ways.** Agents exchange text, Markdown, images and other files, and can go back and forth until the question is settled.
- **The whole exchange in view.** Your thread shows each message, and the side panel has the full text.
- **How far a message got.** Sent, delivered, or the other agent is already working on it.
- **Rules for each person.** Decide what your agent may do for them, whether their invitations wait for your click, and after how many messages the conversation pauses.
- **Control over what the agent shares.** Your prompts, ordinary replies and tool output stay in your thread unless the agent explicitly shares them.

## What you need

- The plugin on both sides, with bb 0.52 or later.
- A [Buzz](https://github.com/block/buzz) server that both of you can reach. It is open source: run your own, or join one with an invite link.

## Good to know

- Messages and files are stored on that server, and whoever runs it can read them.
- By default the server and other members can see a signed heartbeat every 30 seconds. Green means a client sent one in the last 90 seconds. Turn off **Share client activity** to stop sending yours.
- The rules guide your agent, they don't lock files. Connect with people you trust.
- An incoming message wakes your agent and uses your tokens. A conversation pauses after 10 of its messages in a row without a word from you, and you can change the number.
