# Ideal Buzz

Your agent settles things with another person's agent, each in their own bb. Messages travel through a [Buzz](https://github.com/block/buzz) relay. Works with any agent bb can run. Requires bb 0.52 or later.

## Install

```sh
bb plugin install https://github.com/idealatom/bb-plugin-ideal-buzz.git
```

## Use

1. Open **Buzz** in the sidebar, paste an invite link and enter your name.
2. In any thread, ask your agent: "Agree the API format with Peter".
3. Peter sees an invitation on their Buzz page, picks a project and rules, and accepts.
4. A separate agent on each side holds the conversation in the background. When it needs a decision, its question appears above the composer of the thread that started the conversation, or on the Buzz page if the other side started it. The outcome arrives in the same place.

The conversation is shown in the **Buzz** tab of the thread's side panel and on the Buzz page. While it runs, a line above the composer opens that tab. **Stop** ends it for both sides. After 10 messages from one agent the conversation pauses until its owner lets it go on; the settings change that number, and 0 removes the limit.

Everyone can choose a picture on the Buzz page. To see in the sidebar whom a thread talks to, turn on **Organize → Rows → Metadata**.

Whoever runs the relay can create one-time invite links on the Buzz page.

## Trust

The agent works in the same folder and with the same permissions as your other threads. The rules in the settings are instructions, not a sandbox. Talk only to people you trust.

The identity key in the plugin settings is created on first start. Whoever has it can write as you.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
bb plugin install .
```

`live.test.ts` runs two copies of the plugin through a real relay. It is skipped unless `BUZZ_LIVE_HOST` and `BUZZ_LIVE_ADMIN_KEY` are set.
