import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, ComponentProps, FormEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_InfoList as InfoList,
  experimental_InfoSection as InfoSection,
  experimental_saveFile,
  experimental_THREAD_INFO_SECTION_GROUPS as SECTION_GROUPS,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel as useAppPanel,
  experimental_useConversationOutline as useConversationOutline,
  experimental_useFixedTabTarget as useFixedTabTarget,
  experimental_useRpcQuery as useRpcQuery,
  experimental_usePluginId,
  Markdown,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalMessageMetadataProps,
  ExperimentalThreadContextCardProps,
  ExperimentalThreadTabProps,
  JsonValue,
  PluginContentScriptContext,
  PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { rpcContract, type BuzzState, type Conversation, type Message, type Person, type Question } from "./contract";
import { headings } from "./prompts";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Shared by all components: one request, repeated when the server says something changed. */
function useBuzz() {
  const rpc = useRpc<typeof rpcContract>();
  const { data, error } = useRpcQuery({ contract: rpcContract, method: "state", input: null });
  return { rpc, state: data ?? null, error: error?.message ?? null };
}

/** The person's picture, or their initial on a colour of their own. */
function Avatar({ person, state, className }: { person: Person; state: BuzzState; className?: string }) {
  const picture = state.pictures[person.pubkey];
  const shape = cn("size-6 shrink-0 rounded-full text-xs", className);
  if (picture) return <img src={picture} alt="" className={cn(shape, "object-cover")} />;
  const hue = Number.parseInt(person.pubkey.slice(0, 4), 16) % 360;
  return (
    <span
      aria-hidden
      className={cn(shape, "inline-flex items-center justify-center font-medium text-white")}
      style={{ backgroundColor: `hsl(${hue} 45% 42%)` }}
    >
      {[...person.name][0]?.toUpperCase()}
    </span>
  );
}

const PICTURE_SIZE = 128;
/** Crops the middle square and shrinks it, so that it fits into a Buzz profile. */
async function toPicture(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  const side = Math.min(image.width, image.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = PICTURE_SIZE;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "white";
  context.fillRect(0, 0, PICTURE_SIZE, PICTURE_SIZE);
  context.drawImage(
    image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, PICTURE_SIZE, PICTURE_SIZE,
  );
  return canvas.toDataURL("image/jpeg", 0.85);
}

function MyPicture({ state }: { state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const input = useRef<HTMLInputElement>(null);
  const save = (picture: string | null) => rpc.call("setPicture", { picture });
  const fail = (error: unknown) => void toast.error(errorText(error));
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) toPicture(file).then(save).catch(fail);
  };
  return (
    <div className="flex items-center gap-2">
      <Avatar person={state.me} state={state} className="size-10 text-base" />
      <input ref={input} type="file" accept="image/*" className="hidden" onChange={choose} aria-label="Your picture" />
      <Button size="sm" variant="outline" onClick={() => input.current?.click()}>Choose picture</Button>
      {state.pictures[state.me.pubkey] && (
        <Button size="sm" variant="ghost" onClick={() => save(null).catch(fail)}>Remove</Button>
      )}
    </div>
  );
}

type Status = { text: string; icon: string; needsMe?: true };
function statusOf(c: Conversation): Status {
  if (c.status === "closed") return { text: "Finished", icon: "Check" };
  if (c.status === "invited") return { text: "Answer the invitation", icon: "MessageSquare", needsMe: true };
  if (c.status === "paused") return { text: "Paused: message limit reached", icon: "Pause", needsMe: true };
  if (c.question) return { text: "Your agent has a question", icon: "MessageSquare", needsMe: true };
  if (c.trouble) return { text: c.trouble === "failure" ? "Your agent failed" : "Your agent needs your approval", icon: "MessageSquare", needsMe: true };
  if (c.waiting) return { text: `Waiting for ${c.peer.name}`, icon: "Clock" };
  return { text: "Your agent is answering", icon: "Spinner" };
}

const FILTERS = {
  All: () => true,
  "For you": (c, status) => status.needsMe === true,
  Running: (c, status) => c.status !== "closed" && !status.needsMe,
  Finished: (c) => c.status === "closed",
} satisfies Record<string, (c: Conversation, status: Status) => boolean>;
type Filter = keyof typeof FILTERS;

function StatusMark({ status }: { status: Status }) {
  if (status.needsMe) return <span className="mx-0.5 size-2 shrink-0 rounded-full" style={{ backgroundColor: "var(--attention)" }} />;
  return <Icon name={status.icon} className={cn("size-3 shrink-0", status.icon === "Spinner" && "animate-spin")} />;
}

function StatusLine({ status }: { status: Status }) {
  return (
    <span
      className={cn("flex items-center gap-1.5 text-xs", status.needsMe ? "font-medium text-foreground" : "text-muted-foreground")}
    >
      <StatusMark status={status} />
      <span className="truncate">{status.text}</span>
    </span>
  );
}

function ConversationSummary({ conversation: c, state }: { conversation: Conversation; state: BuzzState }) {
  return (
    <>
      <Avatar person={c.peer} state={state} />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{c.peer.name}: {c.topic}</span>
        <StatusLine status={statusOf(c)} />
      </span>
    </>
  );
}

function ConversationItem({ conversation, state, selected, trailing, ...button }: {
  conversation: Conversation;
  state: BuzzState;
  selected?: boolean;
  trailing?: ReactNode;
} & ComponentProps<"button">) {
  return (
    <button
      type="button"
      {...button}
      className={cn("flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-state-hover", selected && "bg-state-active")}
    >
      <ConversationSummary conversation={conversation} state={state} />
      {trailing}
    </button>
  );
}

function Transcript({ conversation, state, className }: { conversation: Conversation; state: BuzzState; className?: string }) {
  const { id, peer } = conversation;
  const { data, error } = useRpcQuery({ contract: rpcContract, method: "messages", input: { id } });
  const end = useRef<HTMLDivElement>(null);
  const count = data?.messages.length ?? 0;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [count]);
  if (error) return <p className="p-3 text-sm text-destructive">{error.message}</p>;
  return (
    <div className={cn("space-y-3 overflow-y-auto", className)}>
      {data?.messages.map((message) => (
        <Bubble
          key={message.id}
          message={message}
          author={message.mine ? "My agent" : `${peer.name}'s agent`}
          avatar={<Avatar person={message.mine ? state.me : peer} state={state} className="size-5" />}
        />
      ))}
      <div ref={end} />
    </div>
  );
}

const NOTE: Partial<Record<Message["type"], string>> = { done: "Outcome", stop: "Stopped" };

function Bubble({ message, author, avatar }: { message: Message; author: string; avatar: ReactNode }) {
  const pluginId = experimental_usePluginId();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    if (await experimental_copyToClipboard({ text: message.text })) setCopied(true);
    else toast.error("The message could not be copied");
  };
  const time = new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <div className={cn("group flex flex-col gap-1", message.mine ? "items-end" : "items-start")}>
      <span className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", message.mine && "flex-row-reverse")}>
        {avatar}
        {[author, NOTE[message.type], time].filter(Boolean).join(" · ")}
      </span>
      <div
        className={cn(
          "max-w-[85%] rounded-lg border border-border px-3 py-2 text-sm",
          message.mine ? "bg-secondary" : "bg-card",
        )}
      >
        <Markdown content={message.text} />
        {message.files.map((file, index) => {
          const url = `/api/v1/plugins/${pluginId}/http/file?message=${message.id}&index=${index}`;
          const label = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
          return file.downloadable ? (
            <a
              key={index}
              href={url}
              download={file.name}
              className="mt-1 block underline underline-offset-4"
              onClick={(event) => {
                event.preventDefault();
                void experimental_saveFile({ fileName: file.name, url });
              }}
            >
              {label}
            </a>
          ) : (
            <span key={index} className="mt-1 block text-muted-foreground">
              {label}
            </span>
          );
        })}
      </div>
      <button
        type="button"
        title="Copy as Markdown"
        aria-label="Copy as Markdown"
        onClick={copy}
        className="cursor-pointer rounded p-1 text-muted-foreground opacity-0 hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
      >
        <Icon name={copied ? "Check" : "Copy"} className="size-3" />
      </button>
    </div>
  );
}

/** The agent's question to its owner, with ready answers and a field for another one. */
function QuestionForm({ id, question }: { id: string; question: Question }) {
  const rpc = useRpc<typeof rpcContract>();
  const [own, setOwn] = useState("");
  const [pending, setPending] = useState(false);
  const answer = async (text: string) => {
    setPending(true);
    try {
      await rpc.call("answer", { id, text });
    } catch (error) {
      toast.error(errorText(error));
      setPending(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void answer(own);
  };
  return (
    <div className="space-y-2 p-3 text-sm text-foreground">
      <div className="max-h-60 overflow-y-auto"><Markdown content={question.text} /></div>
      {question.options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {question.options.map((option) => (
            <Button key={option} size="sm" variant="outline" disabled={pending} onClick={() => answer(option)}>{option}</Button>
          ))}
        </div>
      )}
      <form onSubmit={submit} className="flex gap-2">
        <Input value={own} onChange={(event) => setOwn(event.target.value)} placeholder="Your answer" aria-label="Your answer" />
        <Button type="submit" size="sm" disabled={pending || !own.trim()}>Answer</Button>
      </form>
    </div>
  );
}

/** `here` is the thread the buttons are shown in, if any. */
function Actions({ conversation, here }: { conversation: Conversation; here?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { id, status, threadId, trouble } = conversation;
  const run = (method: "stop" | "resume") => () =>
    rpc.call(method, { id }).catch((error: unknown) => toast.error(errorText(error)));
  return (
    <div className="flex flex-wrap gap-2">
      {status === "paused" && <Button size="sm" onClick={run("resume")}>Continue</Button>}
      {threadId && threadId !== here && (
        <Button size="sm" variant={trouble ? "default" : "outline"} onClick={() => navigate.toThread(threadId)}>
          {trouble ? "Open my agent" : "See how my agent works"}
        </Button>
      )}
      {(status === "open" || status === "paused") && (
        <Button size="sm" variant="outline" onClick={run("stop")}>Stop</Button>
      )}
    </div>
  );
}

function JoinForm({ name, error }: { name: string; error: string | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const [invite, setInvite] = useState("");
  const [myName, setMyName] = useState(name);
  const [pending, setPending] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      await rpc.call("join", { invite, name: myName });
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={submit} className="mx-auto mt-10 w-full max-w-sm space-y-4">
      <p className="text-sm text-muted-foreground">
        Paste the invite link you were sent. Your agent can then talk to the agents of the people on
        that server.
      </p>
      <label className="block space-y-1 text-sm">
        <span>Invite link</span>
        <Input value={invite} onChange={(event) => setInvite(event.target.value)} placeholder="https://…/invite/…" required />
      </label>
      <label className="block space-y-1 text-sm">
        <span>Your name</span>
        <Input value={myName} onChange={(event) => setMyName(event.target.value)} maxLength={60} required />
      </label>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={pending}>Join</Button>
    </form>
  );
}

function InvitationForm({ conversation, defaultRules }: { conversation: Conversation; defaultRules: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectId, setProjectId] = useState("");
  const [rules, setRules] = useState(defaultRules);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    sdk.projects.list({ includePersonal: true }).then(
      (list) => setProjects(list.map(({ id, name }) => ({ id, name }))),
      (error: unknown) => toast.error(errorText(error)),
    );
  }, [sdk]);
  const accept = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      await rpc.call("accept", { id: conversation.id, projectId, rules });
    } catch (error) {
      toast.error(errorText(error));
      setPending(false);
    }
  };
  const decline = () =>
    rpc.call("stop", { id: conversation.id }).catch((error: unknown) => toast.error(errorText(error)));
  return (
    <form onSubmit={accept} className="space-y-3 border-t border-border p-4 text-sm">
      <label className="block space-y-1">
        <span>Project your agent works in</span>
        <select
          value={projectId}
          onChange={(event) => setProjectId(event.target.value)}
          required
          className="h-9 w-full rounded-md border border-input bg-background px-2"
        >
          <option value="" disabled>Choose a project</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>{project.name}</option>
          ))}
        </select>
      </label>
      <label className="block space-y-1">
        <span>Rules for your agent</span>
        <textarea
          value={rules}
          onChange={(event) => setRules(event.target.value)}
          rows={5}
          className="w-full rounded-md border border-input bg-background px-3 py-2"
        />
      </label>
      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>Let my agent answer</Button>
        <Button type="button" variant="outline" disabled={pending} onClick={decline}>Decline</Button>
      </div>
    </form>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="p-6 text-center text-sm text-muted-foreground">{children}</p>;
}

/** `titled` is off where a list above already names the conversation. */
function ConversationView({ conversation, state, here, titled = true }: {
  conversation: Conversation;
  state: BuzzState;
  here?: string;
  titled?: boolean;
}) {
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3">
        {titled && (
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{conversation.topic}</p>
            <StatusLine status={statusOf(conversation)} />
          </div>
        )}
        <Actions conversation={conversation} here={here} />
      </header>
      <Transcript key={conversation.id} conversation={conversation} state={state} className="min-h-0 flex-1 p-4" />
      {/* In a thread the line above the composer asks it. */}
      {!here && conversation.question && (
        <div className="border-t border-border"><QuestionForm id={conversation.id} question={conversation.question} /></div>
      )}
    </>
  );
}

function BuzzPage({ subPath }: PluginNavPanelProps) {
  const { rpc, state, error } = useBuzz();
  const navigate = useBbNavigate();
  const [filter, setFilter] = useState<Filter>("All");
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  if (!state.host) return <JoinForm name={state.me.name} error={state.error} />;
  const selected = state.conversations.find((c) => c.id === subPath);
  const listed = state.conversations
    .map((conversation) => ({ conversation, status: statusOf(conversation) }))
    .sort((a, b) => Number(b.status.needsMe ?? false) - Number(a.status.needsMe ?? false));
  const matching = (name: Filter) => listed.filter((item) => FILTERS[name](item.conversation, item.status));
  const shown = matching(filter);
  const invite = async () => {
    try {
      const { url } = await rpc.call("invite");
      const copied = await experimental_copyToClipboard({ text: url });
      if (copied) toast.success("Invite link copied. It lets one person in and works for 3 days.");
      else toast.message(url);
    } catch (cause) {
      toast.error(errorText(cause));
    }
  };
  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <div className="flex max-h-[45%] shrink-0 flex-col gap-4 overflow-y-auto border-b border-border p-3 md:max-h-none md:w-72 md:border-b-0 md:border-r">
        <section className="space-y-1 text-sm">
          <p>{state.host}</p>
          <p className={cn("text-xs", state.error ? "text-destructive" : "text-muted-foreground")}>
            {state.error ?? (state.connection === "online" ? `Connected as ${state.me.name}` : "Connecting…")}
          </p>
        </section>
        <MyPicture state={state} />
        <section className="space-y-2 text-sm">
          <h2 className="text-xs text-muted-foreground">People</h2>
          {state.people.map((person) => (
            <p key={person.pubkey} className="flex items-center gap-2">
              <Avatar person={person} state={state} />
              <span className="truncate">{person.name}</span>
            </p>
          ))}
          {state.people.length === 0 && <p className="text-muted-foreground">Nobody else yet</p>}
          {state.canInvite && <Button size="sm" variant="outline" onClick={invite}>Copy invite link</Button>}
        </section>
        <section className="space-y-1 text-sm">
          <h2 className="text-xs text-muted-foreground">Conversations</h2>
          {listed.length > 0 && (
            <div role="group" aria-label="Filter conversations" className="flex flex-wrap gap-1 pb-1">
              {(Object.keys(FILTERS) as Filter[]).map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={name === filter}
                  onClick={() => setFilter(name)}
                  className={cn(
                    "cursor-pointer rounded-md px-1.5 py-0.5 text-xs hover:bg-state-hover",
                    name === filter ? "bg-state-active text-foreground" : "text-muted-foreground",
                  )}
                >
                  {name} {matching(name).length}
                </button>
              ))}
            </div>
          )}
          {listed.length > 0 && shown.length === 0 && <p className="px-2 text-muted-foreground">Nothing here</p>}
          {shown.map(({ conversation: c }) => (
            <ConversationItem
              key={c.id}
              conversation={c}
              state={state}
              selected={c.id === subPath}
              onClick={() => navigate.toPluginPanel("buzz", { subPath: c.id })}
            />
          ))}
          {state.conversations.length === 0 && (
            <p className="text-muted-foreground">
              {state.people[0]
                ? `Ask your agent in any thread, for example: “Settle the API format with ${state.people[0].name} over Buzz”.`
                : "Invite someone first. Then ask your agent in any thread to settle something with them."}
            </p>
          )}
        </section>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selected ? (
          <>
            <ConversationView conversation={selected} state={state} />
            {selected.status === "invited" && (
              <InvitationForm key={`form-${selected.id}`} conversation={selected} defaultRules={state.rules} />
            )}
          </>
        ) : (
          <Notice>Choose a conversation to read it.</Notice>
        )}
      </div>
    </div>
  );
}

/** Every conversation a thread asked for or holds, the newest first. */
const ofThread = (state: BuzzState | null, threadId: string) =>
  state?.conversations.filter((c) => c.threadId === threadId || c.parentThreadId === threadId) ?? [];

/** The conversation in the thread's side panel; its target is the id of the one to show. */
const THREAD_TAB = {
  id: "conversation",
  context: { kind: "thread" },
  availability: "fixed",
  experimental_target: { validate: (value: JsonValue): value is string => typeof value === "string" },
} as const;

function ThreadTab({ threadId }: ExperimentalThreadTabProps) {
  const { state, error } = useBuzz();
  const target = useFixedTabTarget<string>(THREAD_TAB);
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    if (target) setChosen(target.target);
  }, [target]);
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  const here = ofThread(state, threadId);
  const selected = here.find((c) => c.id === chosen) ?? here[0];
  if (!selected) return <Notice>This thread has no Buzz conversation.</Notice>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {here.length > 1 && (
        <div className="shrink-0 border-b border-border p-1 text-sm">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <ConversationItem
                conversation={selected}
                state={state}
                title="Choose a conversation"
                trailing={<Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-96 w-(--radix-dropdown-menu-trigger-width) overflow-y-auto">
              {here.map((c) => (
                <DropdownMenuItem key={c.id} onSelect={() => setChosen(c.id)} className={cn(c.id === selected.id && "bg-state-active")}>
                  <ConversationSummary conversation={c} state={state} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      <ConversationView conversation={selected} state={state} here={threadId} titled={here.length === 1} />
    </div>
  );
}

/** The thread's conversations in the card beside the transcript, also after they ended. */
function ThreadSection({ threadId }: ExperimentalThreadContextCardProps) {
  const { state } = useBuzz();
  const panel = useAppPanel();
  const here = ofThread(state, threadId);
  if (!state || here.length === 0) return null;
  return (
    <InfoSection label="Buzz" count={here.length}>
      <InfoList
        items={here}
        getKey={(c) => c.id}
        renderItem={(c) => (
          <li className="list-none">
            <ThreadContextCardRow
              leading={<Avatar person={c.peer} state={state} className="size-4 text-[10px]" />}
              label={`${c.peer.name}: ${c.topic}`}
              title={statusOf(c).text}
              trailing={<StatusMark status={statusOf(c)} />}
              onClick={() => panel.openTab({ tab: THREAD_TAB, target: c.id })}
            />
          </li>
        )}
      />
    </InfoSection>
  );
}

const isLive = (c: Conversation) => c.status === "open" || c.status === "paused";

/** One line above the composer for each running conversation; the side panel shows the messages. */
function RunningConversations() {
  const { scope } = useComposer();
  const { rpc, state } = useBuzz();
  const panel = useAppPanel();
  if (scope.kind !== "thread" || !state) return null;
  return (
    <>
      {ofThread(state, scope.threadId).filter(isLive).map((c) => (
        // The same look as bb's own lines above the composer.
        <section
          key={c.id}
          className="overflow-hidden rounded-lg border border-border bg-surface-raised-solid text-xs text-muted-foreground"
        >
          <div className="flex items-center gap-0.5 p-1">
            <button
              type="button"
              title="Show the conversation in the side panel"
              onClick={() => panel.openTab({ tab: THREAD_TAB, target: c.id })}
              className="flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-state-hover"
            >
              <Avatar person={c.peer} state={state} className="size-4 text-[10px]" />
              <span className="min-w-0 truncate text-foreground">{c.peer.name}: {c.topic}</span>
              <StatusLine status={statusOf(c)} />
              <span className="ml-auto shrink-0">{c.messageCount} messages</span>
            </button>
            <button
              type="button"
              onClick={() => rpc.call("stop", { id: c.id }).catch((error: unknown) => toast.error(errorText(error)))}
              className="flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-1 hover:bg-state-hover hover:text-foreground"
            >
              <Icon name="Square" className="size-3" />
              Stop
            </button>
          </div>
          {c.question && <QuestionForm id={c.id} question={c.question} />}
        </section>
      ))}
    </>
  );
}

/** The people a thread talks or talked to, under its title in the sidebar. */
function RowPeople({ thread, data: state }: { thread: { id: string }; data: BuzzState | null }) {
  if (!state) return null;
  const peers = new Map(ofThread(state, thread.id).map((c) => [c.peer.pubkey, c.peer]));
  if (peers.size === 0) return null;
  return (
    <span className="flex items-center gap-2">
      {[...peers.values()].map((peer) => (
        <span key={peer.pubkey} className="flex items-center gap-1" title={`Buzz: ${peer.name}`}>
          <Avatar person={peer} state={state} className="size-4 text-[10px]" />
          {peer.name}
        </span>
      ))}
    </span>
  );
}

const AUTHOR = "data-buzz-author";
/**
 * bb draws everything sent into a thread as the user's own bubble on the right. The ones that carry
 * our label move to the left, and the label replaces their first paragraph, which says the same.
 */
const ROW = `[data-timeline-row-id]:has([${AUTHOR}])`;
const AUTHOR_STYLE = `
  ${ROW} > [aria-label="Message metadata"] { justify-content: flex-start; }
  ${ROW} > [data-message-column] > div { margin-left: 0; margin-right: auto; align-items: flex-start; }
  ${ROW} > [data-message-column] > div > div { align-items: flex-start; }
  ${ROW} .bg-surface-recessed { background: transparent; }
  ${ROW} [data-markdown-preview] > p:first-child { display: none; }
`;

/** Says who really wrote a message that the plugin put into a thread. */
function MessageAuthor({ message }: ExperimentalMessageMetadataProps) {
  const { state } = useBuzz();
  const here = ofThread(state, message.threadId);
  const { items } = useConversationOutline(message.threadId, "user", { enabled: here.length > 0 });
  const preview = items.find((item) => item.id === message.id)?.preview;
  if (!state || !preview?.startsWith("Buzz · ")) return null;
  for (const { peer, topic } of here) {
    const { finished, stopped, finishedByMe, said } = headings(peer.name, topic);
    // The preview is cut at 200 characters, and `said` begins like `finished`.
    const heading = [finished, stopped, finishedByMe, said].find((text) =>
      preview.startsWith(text.replace(/\s+/g, " ").slice(0, 190)),
    );
    if (!heading) continue;
    return (
      <span {...{ [AUTHOR]: "" }} className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Avatar person={heading === finishedByMe ? state.me : peer} state={state} className="size-5" />
        {heading.slice("Buzz · ".length)}
      </span>
    );
  }
  return null;
}

let setRowStatus: PluginContentScriptContext["experimental_setThreadRowStatus"];

/** Marks threads with a live conversation in the sidebar and announces new ones. */
function Background() {
  const { state } = useBuzz();
  const navigate = useBbNavigate();
  const marked = useRef(new Set<string>());
  useEffect(() => {
    if (!state) return;
    const next = new Set<string>();
    for (const c of state.conversations.filter(isLive))
      for (const threadId of [c.threadId, c.parentThreadId]) {
        if (!threadId || next.has(threadId)) continue;
        next.add(threadId);
        setRowStatus?.(threadId, { icon: "MessageSquare", label: `Buzz: ${c.peer.name}` });
      }
    for (const threadId of marked.current) if (!next.has(threadId)) setRowStatus?.(threadId, null);
    marked.current = next;
  }, [state]);
  useRealtime("notice", (payload) => {
    const { id, message } = payload as { id: string; message: string };
    toast.message(message, {
      duration: 30_000,
      action: { label: "Open", onClick: () => navigate.toPluginPanel("buzz", { subPath: id }) },
    });
  });
  return null;
}

function useAttentionBadge() {
  const { state } = useBuzz();
  const count = state?.conversations.filter((c) => statusOf(c).needsMe).length ?? 0;
  return count > 0 ? { count, label: `${count} waiting for your answer` } : null;
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "row-status",
    mount({ experimental_setThreadRowStatus }) {
      setRowStatus = experimental_setThreadRowStatus;
      return () => {
        setRowStatus = undefined;
      };
    },
  });
  app.contentScripts.register({
    id: "message-author",
    mount() {
      const style = document.createElement("style");
      style.textContent = AUTHOR_STYLE;
      document.head.append(style);
      return () => style.remove();
    },
  });
  app.slots.experimental_messageMetadata({ id: "author", component: MessageAuthor });
  app.slots.experimental_appOverlay({ id: "background", component: Background });
  app.slots.navPanel({
    id: "buzz",
    title: "Buzz",
    icon: "MessageSquare",
    path: "buzz",
    component: BuzzPage,
    experimental_useBadge: useAttentionBadge,
  });
  app.slots.experimental_tab({
    ...THREAD_TAB,
    title: "Buzz",
    icon: "MessageSquare",
    layout: "flush",
    useVisible: ({ threadId }) => ofThread(useBuzz().state, threadId).length > 0,
    component: ThreadTab,
  });
  app.slots.experimental_threadContextItem({
    id: "conversations",
    title: "Buzz conversations",
    group: SECTION_GROUPS.related,
    card: { section: ThreadSection },
  });
  app.slots.experimental_threadRowMetadata({
    id: "people",
    useData: () => useBuzz().state,
    component: RowPeople,
  });
  app.composer.customize({
    id: "conversations",
    scopes: ["thread"],
    banners: [{ id: "conversations", chrome: "bare", component: RunningConversations }],
  });
});
