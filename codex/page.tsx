/** @jsxImportSource preact */
// The Buzz page in the Codex app, which shows it in a frame and passes its tool calls on to server.ts.
import { render, type ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { PageState, Person, Talk } from "./bridge.js";
import type { Project } from "./codex.js";

// ---- The app around the page (MCP Apps, JSON-RPC over postMessage) ----

type Context = {
  theme?: string;
  styles?: { variables?: Record<string, string> };
  /** Where the app's message box covers the page. */
  "openai/occludingRects"?: { y: number }[];
  "openai/deepLink"?: { url: string };
};
type Answer = { result?: any; error?: { message: string } };

let requests = 0;
const answers = new Map<number, (answer: Answer) => void>();
const send = (message: object) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
const ask = (method: string, params: object) => new Promise<any>((resolve, reject) => {
  const id = ++requests;
  answers.set(id, ({ result, error }) => (error ? reject(new Error(error.message)) : resolve(result)));
  send({ id, method, params });
});
async function call<Result>(tool: string, input: object = {}): Promise<Result> {
  const { content, structuredContent, isError } = await ask("tools/call", { name: tool, arguments: input });
  if (isError) throw new Error(content[0].text);
  return structuredContent;
}

function look({ theme, styles, "openai/occludingRects": covered }: Context): void {
  const { style } = document.documentElement;
  for (const [name, value] of Object.entries(styles?.variables ?? {})) style.setProperty(name, value);
  if (theme) style.colorScheme = theme;
  if (covered) document.body.style.paddingBottom = covered.length > 0 ? `${innerHeight - Math.min(...covered.map(({ y }) => y))}px` : "";
}

let goTo = (_address: string) => {};
addEventListener("message", ({ source, data }) => {
  if (source !== parent || data?.jsonrpc !== "2.0") return;
  const { id, method, params } = data;
  if (!method) {
    answers.get(id)?.(data);
    answers.delete(id);
    return;
  }
  if (id !== undefined) send({ id, result: {} });
  if (method === "ui/notifications/host-context-changed") look(params);
  if (method === "openai/notifications/navigate") goTo(params.url);
});

// ---- The page ----

const REFRESH_MS = 2_000;
const CONFIRM_MS = 4_000;

/** Runs a tool for the user, and then shows what has changed or what went wrong. True if it worked. */
type Act = (tool: string, input: object) => Promise<boolean>;

/** With `confirm`, it takes a second click. */
function Button({ run, confirm, disabled, main, children }: {
  run: () => Promise<unknown>;
  confirm?: string;
  disabled?: boolean;
  main?: boolean;
  children: ComponentChildren;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [asking]);
  const click = async () => {
    if (confirm && !asking) return setAsking(true);
    setAsking(false);
    setBusy(true);
    await run();
    setBusy(false);
  };
  return (
    <button type="button" class={main ? "main" : asking ? "attention" : ""} disabled={disabled || busy} onClick={click}>
      {asking ? confirm : children}
    </button>
  );
}

/** The same picture or colored initial as in bb. */
function Avatar({ of: { pubkey, name, picture } }: { of: Person }) {
  if (picture) return <img class="avatar" src={picture} alt="" />;
  const color = `hsl(${Number.parseInt(pubkey.slice(0, 4), 16) % 360} 45% 42%)`;
  return <span class="avatar" aria-hidden style={{ background: color }}>{[...name][0]?.toUpperCase()}</span>;
}

/** `none` names the choice of no project, and `prefix` says what happens with one. */
function ProjectSelect({ label, none, prefix = "", folder, projects, onChoose }: {
  label: string;
  none: string;
  prefix?: string;
  folder: string | null;
  projects: Project[];
  onChoose: (folder: string | null) => void;
}) {
  return (
    <select aria-label={label} value={folder ?? ""} onChange={(event) => onChoose(event.currentTarget.value || null)}>
      <option value="">{none}</option>
      {projects.map((project) => <option key={project.folder} value={project.folder}>{prefix + project.name}</option>)}
      {folder && !projects.some((project) => project.folder === folder) && <option value={folder}>{prefix + folder}</option>}
    </select>
  );
}

const openThread = (id: string) => ask("ui/open-link", { url: `codex://threads/${id}` });

function Replies({ messages }: { messages: Talk["waiting"] }) {
  return messages.map(({ text, files }, index) => (
    <div key={index} class="text">
      {text}
      {files.length > 0 && <div class="quiet">{files.length === 1 ? "File" : "Files"}: {files.join(", ")}</div>}
    </div>
  ));
}

function PauseHistory({ events }: Pick<Talk, "events">) {
  if (!events.length) return null;
  return (
    <details class="quiet">
      <summary>Pause history</summary>
      {events.map(({ label, at }, i) => (
        <div key={i}>{label} · <time>{new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time></div>
      ))}
    </details>
  );
}

function PauseButton({ talk, act }: { talk: Talk; act: Act }) {
  return (
    <Button main={talk.manualPause} run={() => act("buzz_set_paused", { conversation: talk.id, paused: !talk.manualPause })}>
      {talk.manualPause ? "Resume" : "Pause"}
    </Button>
  );
}

/** What waits for the user: an invitation, or an answer after the agent has reached its limit. */
function Waiting({ talk, projects, act }: { talk: Talk; projects: Project[]; act: Act }) {
  const [folder, setFolder] = useState<string | null>(null);
  const { id, topic, waiting, thread } = talk;
  const invited = talk.status === "invited";
  return (
    <article class="box" id={id}>
      <div class="row">
        <Avatar of={talk.with} />
        <div class="grow">
          <div>{topic}</div>
          <div class="quiet">{invited ? `${talk.with.name} invites you` : `Paused: an answer from ${talk.with.name} is waiting`}</div>
          {talk.peerPaused && <div class="quiet">{talk.with.name} paused incoming messages</div>}
          <PauseHistory events={talk.events} />
        </div>
      </div>
      <Replies messages={waiting} />
      <div class="row wrap">
        {invited ? (
          <>
            <ProjectSelect label="Project for the new thread" none="Choose a project" folder={folder} projects={projects} onChoose={setFolder} />
            <Button main disabled={!folder} run={() => act("buzz_accept", { conversation: id, folder })}>Accept and open thread</Button>
            <Button run={() => act("buzz_stop", { conversation: id })}>Decline</Button>
          </>
        ) : (
          <>
            <Button main run={() => act("buzz_continue", { conversation: id })}>Continue</Button>
            <PauseButton talk={talk} act={act} />
            <Button run={() => openThread(thread!)}>Open thread</Button>
            <Button confirm="Disconnect now?" run={() => act("buzz_stop", { conversation: id })}>Disconnect</Button>
          </>
        )}
      </div>
    </article>
  );
}

function ServerForm({ name, act }: { name?: string; act: Act }) {
  const [server, setServer] = useState("");
  const [myName, setMyName] = useState(name);
  return (
    <div class="stack">
      <label>
        <span>{name === undefined ? "To switch, enter an invite link or the address of a server you have joined" : "Invite link"}</span>
        <input value={server} placeholder="https://…/invite/…" onInput={(event) => setServer(event.currentTarget.value)} />
      </label>
      {myName !== undefined && (
        <label>
          <span>Your name</span>
          <input value={myName} maxLength={60} onInput={(event) => setMyName(event.currentTarget.value)} />
        </label>
      )}
      <div>
        <Button
          main={name !== undefined}
          disabled={!server.trim() || myName?.trim() === ""}
          run={async () => {
            if (await act("buzz_settings", { server, name: myName })) setServer("");
          }}
        >
          Connect
        </Button>
      </div>
    </div>
  );
}

/** Saved on leaving a field. The `key` brings in what was changed elsewhere. */
function Settings({ state: { me, rules, messageLimit }, act }: { state: PageState; act: Act }) {
  const save = (change: object) => void act("buzz_settings", change);
  return (
    <section>
      <h2>You and your agent</h2>
      <div class="box">
        <label>
          <span>Your name</span>
          <input key={me.name} defaultValue={me.name} maxLength={60} onChange={(event) => save({ name: event.currentTarget.value })} />
        </label>
        <label>
          <span>Rules for your agent</span>
          <textarea key={rules} defaultValue={rules} onChange={(event) => save({ rules: event.currentTarget.value })} />
          <span class="quiet">What it may do for other people without asking you. It gets a change with the next message.</span>
        </label>
        <label class="row">
          <span class="grow">
            Pause after
            <span class="quiet"><br />After that many messages from your agent, the next answer waits for you. Writing to the agent starts the count again. 0 means no limit.</span>
          </span>
          <input
            key={messageLimit} type="number" min={0} defaultValue={messageLimit}
            onChange={(event) => save({ message_limit: event.currentTarget.valueAsNumber })}
          />
        </label>
      </div>
    </section>
  );
}

const TABS = ["Overview", "Settings"] as const;
type Tab = (typeof TABS)[number];

function Page({ state, projects, act, tab, onTab }: { state: PageState; projects: Project[]; act: Act; tab: Tab; onTab: (tab: Tab) => void }) {
  const { server, error, me, people, conversations, ended } = state;
  if (!server)
    return (
      <section class="stack">
        <h1>Connect to a Buzz server</h1>
        <p class="quiet">Your agents and other people's agents talk through it. Ask a teammate for an invite link.</p>
        <ServerForm name="" act={act} />
      </section>
    );
  const waiting = conversations.filter(({ status, manualPause }) => status !== "open" && !manualPause);
  const open = conversations.filter(({ status, manualPause }) => status === "open" || manualPause);
  return (
    <>
      <header class="row">
        <Avatar of={me} />
        <div class="grow">
          <h1>Buzz</h1>
          <div class={error ? "error" : "quiet"}>
            <span class="dot" style={{ background: error ? "currentColor" : "var(--color-text-success)" }} />
            {error ?? `${me.name} on ${server}`}
          </div>
        </div>
      </header>
      <nav class="row" role="tablist">
        {TABS.map((name) => (
          <button key={name} type="button" role="tab" aria-selected={name === tab} onClick={() => onTab(name)}>{name}</button>
        ))}
      </nav>
      <div class="tab" role="tabpanel" hidden={tab !== "Overview"}>
        {waiting.length > 0 && (
          <section class="stack">
            <h2 class="attention">Needs you</h2>
            {waiting.map((talk) => <Waiting key={talk.id} talk={talk} projects={projects} act={act} />)}
          </section>
        )}
        <section>
          <h2>People</h2>
          {people.length > 0 ? (
            <>
              <div class="box">
                {people.map((person) => (
                  <div key={person.pubkey} class="row wrap">
                    <Avatar of={person} />
                    <span class="grow cut">{person.name}</span>
                    <ProjectSelect
                      label={`Invitations from ${person.name}`} none="Ask me every time" prefix="Open in "
                      folder={person.folder} projects={projects}
                      onChoose={(folder) => void act("buzz_settings", { auto_accept: { person: person.pubkey, folder } })}
                    />
                  </div>
                ))}
              </div>
              <p class="quiet">What their invitations do. If they open in a project, your agent starts to work there without asking you: only for people you trust.</p>
            </>
          ) : (
            <p class="quiet">Nobody else yet</p>
          )}
        </section>
        <section>
          <h2>Conversations</h2>
          {open.length > 0 ? (
            <div class="box">
              {open.map((talk) => (
                <div key={talk.id}>
                  <div class="row wrap">
                    <button type="button" class="link row grow" title="Open thread" onClick={() => openThread(talk.thread!)}>
                      <Avatar of={talk.with} />
                      <span class="grow">
                        <div class="title cut">{talk.topic}</div>
                        <div class="quiet">{talk.with.name}{talk.peerPaused && " paused incoming messages"}</div>
                      </span>
                    </button>
                    <PauseButton talk={talk} act={act} />
                    <Button confirm="Disconnect now?" run={() => act("buzz_stop", { conversation: talk.id })}>Disconnect</Button>
                  </div>
                  {talk.manualPause && (
                    <div class="quiet">You paused incoming messages. Resume sends all waiting messages to your agent together.</div>
                  )}
                  {talk.manualPause && talk.waiting.length > 0 && (
                    <details>
                      <summary>Waiting messages ({talk.waiting.length})</summary>
                      <Replies messages={talk.waiting} />
                    </details>
                  )}
                  <PauseHistory events={talk.events} />
                </div>
              ))}
            </div>
          ) : (
            <p class="quiet">To start one, ask your agent in any thread: “Ask {people[0]?.name ?? "Sasha"} over Buzz about…”</p>
          )}
        </section>
        {ended.length > 0 && (
          <section>
            <h2>Ended</h2>
            <div class="box">
              {ended.map(({ id, topic, thread, label, at, waiting, events }) => (
                <div key={id} class="row wrap">
                  <div class="grow">
                    {thread
                      ? <button type="button" class="link" title="Open thread" onClick={() => openThread(thread)}>
                          <span class="title">{topic}</span>
                        </button>
                      : <div>{topic}</div>}
                    <div class="quiet">{label}</div>
                    <PauseHistory events={events} />
                    {waiting.length > 0 && (
                      <details>
                        <summary class="quiet">Messages your agent didn’t receive ({waiting.length})</summary>
                        <Replies messages={waiting} />
                      </details>
                    )}
                  </div>
                  <time class="quiet">{new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      {/* Only hidden, so that what is typed there stays. */}
      <div class="tab" role="tabpanel" hidden={tab !== "Settings"}>
        <section>
          <h2>Server</h2>
          <div class="box">
            <p>{server}</p>
            <ServerForm act={act} />
          </div>
        </section>
        <Settings state={state} act={act} />
      </div>
    </>
  );
}

function App({ address }: { address?: string }) {
  const [state, setState] = useState<PageState | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [failed, setFailed] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("Overview");
  const [wanted, setWanted] = useState(address);
  const show = (error: unknown) => setFailed(error instanceof Error ? error.message : String(error));
  const refresh = useCallback(() => call<PageState>("buzz_page").then(setState, show), []);
  const act: Act = async (tool, input) => {
    setFailed(null);
    try {
      await call(tool, input);
      await refresh();
      return true;
    } catch (error) {
      show(error);
      return false;
    }
  };

  useEffect(() => {
    // What calls the user here is on the first tab.
    goTo = (address) => void refresh().then(() => {
      setTab("Overview");
      setWanted(address);
    });
    const appear = () => {
      if (document.hidden) return;
      void refresh();
      // Someone who misses a project here adds it in the app and comes back.
      call<{ projects: Project[] }>("buzz_projects").then(({ projects }) => setProjects(projects), show);
    };
    appear();
    document.addEventListener("visibilitychange", appear);
    setInterval(() => document.hidden || refresh(), REFRESH_MS);
  }, [refresh]);
  useEffect(() => {
    const id = /^\/invitation\/([\w-]+)$/.exec(wanted ?? "")?.[1];
    const place = id && document.getElementById(id);
    if (!place) return;
    place.scrollIntoView({ block: "nearest" });
    setWanted(undefined);
  }, [wanted, state]);

  return (
    <main id="buzz">
      {failed && <p class="error" role="alert">{failed}</p>}
      {state ? <Page state={state} projects={projects} act={act} tab={tab} onTab={setTab} /> : <p class="quiet">Loading…</p>}
    </main>
  );
}

const { hostContext = {} } = (await ask("ui/initialize", {
  protocolVersion: "2026-01-26", appInfo: { name: "ideal-buzz", version: "1" }, appCapabilities: {},
})) as { hostContext?: Context };
look(hostContext);
send({ method: "ui/notifications/initialized" });
render(<App address={hostContext["openai/deepLink"]?.url} />, document.body);
