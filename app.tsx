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
import { rpcContract, type BuzzState, type Conversation, type Message, type Person } from "./contract";
import { headings } from "./prompts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
    <div className="flex flex-wrap items-center gap-2">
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
  if (c.status === "closed") return { text: "Disconnected", icon: "Check" };
  if (c.status === "invited") return { text: "Answer the invitation", icon: "MessageSquare", needsMe: true };
  if (c.status === "paused") return { text: "Paused: message limit reached", icon: "Pause", needsMe: true };
  return { text: "Active", icon: "MessageSquare" };
}

type Filter = Conversation["status"];
const FILTERS = {
  invited: "Invitations",
  paused: "Paused",
  open: "Active",
  closed: "Disconnected",
} satisfies Record<Filter, string>;

function ConversationFilter({ conversations, selected, onChange }: {
  conversations: Conversation[];
  selected: Filter[];
  onChange: (filters: Filter[]) => void;
}) {
  const statuses = Object.keys(FILTERS) as Filter[];
  const all = selected.length === 0;
  const toggle = (status: Filter) => {
    const next = selected.includes(status) ? selected.filter((s) => s !== status) : [...selected, status];
    onChange(next.length === statuses.length ? [] : next);
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost" size="icon" aria-label="Filter conversations"
          className={cn("size-6", all ? "text-muted-foreground" : "bg-state-active text-foreground")}
        >
          <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M3 4h18l-7 9v5l-4 2v-7z" />
          </svg>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48" mobileTitle="Filter conversations">
        <DropdownMenuCheckboxItem checked={all} onCheckedChange={() => onChange([])} onSelect={(e) => e.preventDefault()}>
          All <span className="ml-auto text-muted-foreground">{conversations.length}</span>
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {statuses.map((status) => (
          <DropdownMenuCheckboxItem
            key={status}
            checked={selected.includes(status)}
            onCheckedChange={() => toggle(status)}
            onSelect={(e) => e.preventDefault()}
          >
            {FILTERS[status]}
            <span className="ml-auto text-muted-foreground">{conversations.filter((c) => c.status === status).length}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StatusMark({ status }: { status: Status }) {
  if (status.needsMe) return <span className="mx-0.5 size-2 shrink-0 rounded-full" style={{ backgroundColor: "var(--attention)" }} />;
  return <Icon name={status.icon} className="size-3 shrink-0" />;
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
          author={message.mine ? "My agent" : peer.name}
          avatar={<Avatar person={message.mine ? state.me : peer} state={state} className="size-5" />}
        />
      ))}
      <div ref={end} />
    </div>
  );
}

const NOTE: Partial<Record<Message["type"], string>> = { stop: "Disconnected" };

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

/** `here` is the thread the buttons are shown in, if any. */
function Actions({ conversation, here }: { conversation: Conversation; here?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { id, status, threadId } = conversation;
  const run = (method: "stop" | "resume") => () =>
    rpc.call(method, { id }).catch((error: unknown) => toast.error(errorText(error)));
  return (
    <div className="flex flex-wrap gap-2">
      {status === "paused" && <Button size="sm" onClick={run("resume")}>Continue</Button>}
      {threadId && threadId !== here && (
        <Button size="sm" variant="outline" onClick={() => navigate.toThread(threadId)}>
          Open thread
        </Button>
      )}
      {(status === "open" || status === "paused") && (
        <Button size="sm" variant="outline" onClick={run("stop")}>Disconnect</Button>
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
        Paste the invite link to connect with people on this server.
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
  const navigate = useBbNavigate();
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
      const { threadId } = await rpc.call("accept", { id: conversation.id, projectId, rules });
      navigate.toThread(threadId);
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
        <span>Project for the new thread</span>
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
      <p className="text-xs text-muted-foreground">Your agent can send messages and files. Normal replies in your thread stay private.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={pending}>Accept and open thread</Button>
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
    </>
  );
}

const MIN_WIDTH = 248;
const DEFAULT_WIDTH = 288;
const MAX_WIDTH = 520;
const MIN_DETAIL_WIDTH = 320;

function BuzzPanels({ children: [sidebar, detail] }: { children: [ReactNode, ReactNode] }) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [max, setMax] = useState(MAX_WIDTH);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      setMax(Math.min(MAX_WIDTH, Math.floor(entry!.contentRect.width) - MIN_DETAIL_WIDTH));
    });
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);
  const split = max >= MIN_WIDTH;
  const size = Math.min(max, width);
  const resize = (value: number) => setWidth(Math.max(MIN_WIDTH, Math.min(max, value)));
  return (
    <div ref={container} className={cn("flex h-full min-h-0", !split && "flex-col")}>
      <div
        style={split ? { width: size } : undefined}
        className={cn(
          "flex shrink-0 flex-col gap-4 overflow-y-auto border-border p-3 wrap-anywhere",
          split ? "border-r" : "max-h-[45%] border-b",
        )}
      >
        {sidebar}
      </div>
      {split && (
        <div
          role="separator" tabIndex={0} aria-label="Conversation list width" aria-orientation="vertical"
          aria-valuemin={MIN_WIDTH} aria-valuemax={max} aria-valuenow={size}
          className="relative z-10 -mx-1 w-2 shrink-0 cursor-col-resize touch-none select-none hover:bg-state-hover focus-visible:bg-state-active active:bg-state-active"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX - container.current!.getBoundingClientRect().left);
          }}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            resize(size + (e.key === "ArrowLeft" ? -16 : 16));
          }}
          onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
        />
      )}
      {detail}
    </div>
  );
}

function BuzzPage({ subPath }: PluginNavPanelProps) {
  const { rpc, state, error } = useBuzz();
  const navigate = useBbNavigate();
  const [filters, setFilters] = useState<Filter[]>([]);
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  if (!state.host) return <JoinForm name={state.me.name} error={state.error} />;
  const selected = state.conversations.find((c) => c.id === subPath);
  const listed = state.conversations
    .map((conversation) => ({ conversation, status: statusOf(conversation) }))
    .sort((a, b) => Number(b.status.needsMe ?? false) - Number(a.status.needsMe ?? false));
  const shown = listed.filter(({ conversation }) => !filters.length || filters.includes(conversation.status));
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
    <BuzzPanels>
      <>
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
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs text-muted-foreground">
              Conversations {filters.length > 0 && `· ${shown.length} / ${listed.length}`}
            </h2>
            {listed.length > 0 && (
              <ConversationFilter conversations={state.conversations} selected={filters} onChange={setFilters} />
            )}
          </div>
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
                ? `In a thread, ask your agent to contact ${state.people[0].name} over Buzz.`
                : "Invite someone, then ask your agent to contact them."}
            </p>
          )}
        </section>
      </>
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
    </BuzzPanels>
  );
}

/** Conversations linked to this thread, newest first. */
const ofThread = (state: BuzzState | null, threadId: string) =>
  state?.conversations.filter((c) => c.threadId === threadId) ?? [];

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
  if (!selected) return <Notice>This thread has no Buzz conversations.</Notice>;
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
              Disconnect
            </button>
          </div>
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

/** Receipts are UI metadata, never additional messages or model turns. */
function BuzzMetadata({ message }: ExperimentalMessageMetadataProps) {
  const { state } = useBuzz();
  const here = ofThread(state, message.threadId);
  const enabled = here.length > 0;
  const { items, status } = useConversationOutline(message.threadId, message.role, { enabled });
  const { data } = useRpcQuery({
    contract: rpcContract, method: "receipts", input: { threadId: message.threadId },
    enabled: enabled && message.role === "assistant",
  });
  const panel = useAppPanel();
  if (!state || !enabled) return null;
  const index = items.findIndex((item) => item.id === message.id);
  if (index < 0) return null;
  if (message.role === "assistant") {
    if (!data?.length || !message.turnId || status !== "ready") return null;
    const previous = items[index - 1]?.messageSeq ?? 0;
    const sent = data.filter((r) =>
      r.turnId === message.turnId && r.afterSeq >= previous && r.afterSeq < message.messageSeq);
    if (!sent.length) return null;
    return (
      <span className="flex w-full min-w-0 max-w-lg flex-col gap-1.5 py-1">
        {sent.map((receipt) => {
          const conversation = here.find((c) => c.id === receipt.conversationId);
          if (!conversation) return null;
          return (
            <button
              key={receipt.id}
              type="button"
              onClick={() => panel.openTab({ tab: THREAD_TAB, target: conversation.id })}
              className="flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg border border-border bg-surface-raised-solid px-3 py-2 text-left text-xs text-foreground hover:bg-state-hover"
            >
              <span className="flex w-full min-w-0 items-center gap-1.5 font-medium">
                <Avatar person={conversation.peer} state={state} className="size-4" />
                <span className="truncate">Buzz → {conversation.peer.name}</span>
                <Icon name="Check" className="ml-auto size-3 shrink-0 text-muted-foreground" />
              </span>
              <span className="line-clamp-2 whitespace-normal wrap-anywhere">{receipt.text}</span>
              {receipt.files.length > 0 && (
                <span className="flex max-w-full items-center gap-1 text-muted-foreground">
                  <Icon name="Paperclip" className="size-3 shrink-0" />
                  <span className="truncate">{receipt.files.join(" · ")}</span>
                </span>
              )}
            </button>
          );
        })}
      </span>
    );
  }
  const preview = items[index]!.preview;
  if (!preview.startsWith("Buzz · ")) return null;
  for (const { peer, topic } of here) {
    const { stopped, said } = headings(peer.name, topic);
    const heading = [stopped, said].find((text) => {
      const label = text.replace(/\s+/g, " ");
      return preview === label || preview.startsWith(`${label} `.slice(0, 190));
    });
    if (!heading) continue;
    return (
      <span {...{ [AUTHOR]: "" }} className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Avatar person={peer} state={state} className="size-5" />
        Buzz ← {heading.slice("Buzz · ".length)}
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
    for (const c of state.conversations.filter(isLive)) {
      if (!c.threadId || next.has(c.threadId)) continue;
      next.add(c.threadId);
      setRowStatus?.(c.threadId, { icon: "MessageSquare", label: `Buzz: ${c.peer.name}` });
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
  app.slots.experimental_messageMetadata({ id: "author", component: BuzzMetadata });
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
