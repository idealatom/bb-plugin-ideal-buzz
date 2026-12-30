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
import { rpcContract, type BuzzState, type Conversation, type Member, type Message, type Person, type ThreadMessage } from "./contract";
import { HEADING, REF_LENGTH } from "./prompts";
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

const initialOf = (person: Person) => [...person.name][0]?.toUpperCase() ?? "";
const colorOf = (person: Person) => `hsl(${Number.parseInt(person.pubkey.slice(0, 4), 16) % 360} 45% 42%)`;

/** The person's picture, or their initial on a colour of their own. */
function Avatar({ person, state, className }: { person: Person; state: BuzzState; className?: string }) {
  const picture = state.pictures[person.pubkey];
  const shape = cn("size-6 shrink-0 rounded-full text-xs", className);
  if (picture) return <img src={picture} alt="" className={cn(shape, "object-cover")} />;
  return (
    <span
      aria-hidden
      className={cn(shape, "inline-flex items-center justify-center font-medium text-white")}
      style={{ backgroundColor: colorOf(person) }}
    >
      {initialOf(person)}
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

/** What the side panel shows: a conversation and, if a line in the thread was clicked, the message to scroll to. */
type Target = { conversation: string; message: string | null };

function Transcript({ conversation, state, target, className }: {
  conversation: Conversation;
  state: BuzzState;
  target?: Target | null;
  className?: string;
}) {
  const { id, peer } = conversation;
  const { data, error } = useRpcQuery({ contract: rpcContract, method: "messages", input: { id } });
  const end = useRef<HTMLDivElement>(null);
  const count = data?.messages.length ?? 0;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [count]);
  const wanted = useRef<HTMLDivElement>(null);
  const loaded = count > 0;
  useEffect(() => {
    wanted.current?.scrollIntoView({ block: "center" });
    wanted.current?.animate([{ backgroundColor: "var(--state-active)" }, { backgroundColor: "transparent" }], 2000);
  }, [target, loaded]);
  if (error) return <p className="p-3 text-sm text-destructive">{error.message}</p>;
  return (
    <div className={cn("space-y-3 overflow-y-auto", className)}>
      {data?.messages.map((message) => (
        <div key={message.id} ref={message.id === target?.message ? wanted : undefined} className="rounded-lg">
          <Bubble
            message={message}
            author={message.mine ? "My agent" : peer.name}
            avatar={<Avatar person={message.mine ? state.me : peer} state={state} className="size-5" />}
          />
        </div>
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

function RulesField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="block space-y-1">
      <span>Rules for your agent</span>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        rows={5}
        maxLength={8000}
        className="w-full rounded-md border border-input bg-background px-3 py-2"
      />
    </label>
  );
}

/** The rules of a running conversation. The agent gets them again with each message from the other side. */
function Rules({ conversation: { id, peer, rules } }: { conversation: Conversation }) {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  if (draft === null) {
    return (
      <button
        type="button"
        title="Edit the rules"
        onClick={() => setDraft(rules)}
        className="block w-full shrink-0 cursor-pointer border-b border-border px-3 py-2 text-left text-xs hover:bg-state-hover"
      >
        <span className="flex items-center justify-between text-muted-foreground">
          Rules for your agent <span>Edit</span>
        </span>
        <span className="mt-1 line-clamp-3 whitespace-pre-line wrap-anywhere">{rules || "No rules"}</span>
      </button>
    );
  }
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      await rpc.call("setRules", { id, rules: draft });
      setDraft(null);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={save} className="shrink-0 space-y-2 border-b border-border p-3 text-sm">
      <RulesField value={draft} onChange={setDraft} />
      <p className="text-xs text-muted-foreground">Your agent gets them with the next message from {peer.name}.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={pending || draft === rules}>Save</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setDraft(null)}>Cancel</Button>
      </div>
    </form>
  );
}

/** `none` names the empty choice; it can be picked only where a project is optional. */
function ProjectField({ value, onChange, none, required }: {
  value: string;
  onChange: (projectId: string) => void;
  none: string;
  required?: boolean;
}) {
  const sdk = useSdk();
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    sdk.projects.list({ includePersonal: true }).then(
      (list) => setProjects(list.map(({ id, name }) => ({ id, name }))),
      (error: unknown) => toast.error(errorText(error)),
    );
  }, [sdk]);
  return (
    <label className="block space-y-1">
      <span>Project for new threads</span>
      <select
        // A deleted project has to be chosen again.
        value={projects.some(({ id }) => id === value) ? value : ""}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        className="h-9 w-full rounded-md border border-input bg-background px-2"
      >
        <option value="" disabled={required}>{none}</option>
        {projects.map((project) => (
          <option key={project.id} value={project.id}>{project.name}</option>
        ))}
      </select>
    </label>
  );
}

const personPath = (person: Person) => `person-${person.pubkey}`;

/** What to do when this person invites you. */
function PersonForm({ person, state }: { person: Member; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const [projectId, setProjectId] = useState(person.projectId ?? "");
  const [rules, setRules] = useState(person.rules);
  const [autoAccept, setAutoAccept] = useState(person.autoAccept);
  const [pending, setPending] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      await rpc.call("setPerson", {
        pubkey: person.pubkey, projectId: projectId || null, rules, autoAccept: autoAccept && projectId !== "",
      });
      toast.success("Saved");
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={save} className="space-y-4 overflow-y-auto p-4 text-sm">
      <p className="flex items-center gap-2 font-medium">
        <Avatar person={person} state={state} /> When {person.name} invites you
      </p>
      <ProjectField value={projectId} onChange={setProjectId} none="Ask every time" />
      <RulesField value={rules} onChange={setRules} />
      <label className={cn("flex items-start gap-2", !projectId && "text-muted-foreground")}>
        <input
          type="checkbox"
          checked={autoAccept && projectId !== ""}
          disabled={!projectId}
          onChange={(event) => setAutoAccept(event.target.checked)}
          className="mt-0.5"
        />
        <span>
          Accept automatically
          <span className="block text-xs text-muted-foreground">
            {projectId
              ? "A thread opens and your agent starts to work without asking you. Only for people you trust."
              : "Choose a project first."}
          </span>
        </span>
      </label>
      <Button type="submit" size="sm" disabled={pending}>Save</Button>
    </form>
  );
}

function InvitationForm({ conversation, state }: { conversation: Conversation; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const person = state.people.find(({ pubkey }) => pubkey === conversation.peer.pubkey);
  const [projectId, setProjectId] = useState(person?.projectId ?? "");
  const [rules, setRules] = useState(person?.rules ?? state.rules);
  const [pending, setPending] = useState(false);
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
      <ProjectField value={projectId} onChange={setProjectId} none="Choose a project" required />
      <RulesField value={rules} onChange={setRules} />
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
function ConversationView({ conversation, state, target, here, titled = true }: {
  conversation: Conversation;
  state: BuzzState;
  target?: Target | null;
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
      {isLive(conversation) && <Rules key={`rules-${conversation.id}`} conversation={conversation} />}
      <Transcript key={conversation.id} conversation={conversation} state={state} target={target} className="min-h-0 flex-1 p-4" />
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
  const person = state.people.find((p) => personPath(p) === subPath);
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
        <section className="space-y-1 text-sm">
          <h2 className="text-xs text-muted-foreground">People</h2>
          {state.people.map((person) => (
            <button
              key={person.pubkey}
              type="button"
              title="Settings for this person's invitations"
              onClick={() => navigate.toPluginPanel("buzz", { subPath: personPath(person) })}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-state-hover",
                personPath(person) === subPath && "bg-state-active",
              )}
            >
              <Avatar person={person} state={state} />
              <span className="min-w-0 flex-1 truncate">{person.name}</span>
              {person.autoAccept && <span className="text-xs text-muted-foreground">Auto-accept</span>}
            </button>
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
              <InvitationForm key={`form-${selected.id}`} conversation={selected} state={state} />
            )}
          </>
        ) : person ? (
          <PersonForm key={person.pubkey} person={person} state={state} />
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

/** The conversation in the thread's side panel. */
const THREAD_TAB = {
  id: "conversation",
  context: { kind: "thread" },
  availability: "fixed",
  experimental_target: {
    validate: (value: JsonValue): value is Target =>
      typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.conversation === "string",
  },
} as const;

function ThreadTab({ threadId }: ExperimentalThreadTabProps) {
  const { state, error } = useBuzz();
  const target = useFixedTabTarget<Target>(THREAD_TAB);
  const [chosen, setChosen] = useState<Target | null>(null);
  useEffect(() => {
    if (target) setChosen(target.target);
  }, [target]);
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  const here = ofThread(state, threadId);
  const selected = here.find((c) => c.id === chosen?.conversation) ?? here[0];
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
                <DropdownMenuItem key={c.id} onSelect={() => setChosen({ conversation: c.id, message: null })} className={cn(c.id === selected.id && "bg-state-active")}>
                  <ConversationSummary conversation={c} state={state} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      <ConversationView conversation={selected} state={state} target={chosen} here={threadId} titled={here.length === 1} />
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
              onClick={() => panel.openTab({ tab: THREAD_TAB, target: { conversation: c.id, message: null } })}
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
              onClick={() => panel.openTab({ tab: THREAD_TAB, target: { conversation: c.id, message: null } })}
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

/** The person's round picture as a CSS image. */
function avatarImage(person: Person, state: BuzzState): string {
  const picture = state.pictures[person.pubkey];
  const initial = [...initialOf(person)].map((char) => `&#${char.codePointAt(0)};`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><clipPath id="c"><circle cx="8" cy="8" r="8"/></clipPath>${
    picture
      ? `<image href="${picture}" width="16" height="16" preserveAspectRatio="xMidYMid slice" clip-path="url(#c)"/>`
      : `<circle cx="8" cy="8" r="8" fill="${colorOf(person)}"/><text x="8" y="11.5" text-anchor="middle" font-family="system-ui" font-size="10" font-weight="500" fill="white">${initial}</text>`
  }</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * The people a thread talks or talked to, between the provider's icon and the title in the sidebar.
 * bb has no slot there, only a second line that makes the row taller, so a style sheet draws them.
 */
function SidebarPeople({ state }: { state: BuzzState }) {
  const peers = new Map<string, Person>();
  const threads = new Map<string, Set<string>>();
  for (const { peer, threadId } of state.conversations) {
    if (!threadId) continue;
    peers.set(peer.pubkey, peer);
    threads.set(threadId, (threads.get(threadId) ?? new Set()).add(peer.pubkey));
  }
  const images = [...peers.values()].map((peer) => `--buzz-${peer.pubkey}: ${avatarImage(peer, state)};`);
  const rows = [...threads].map(([threadId, people]) => {
    const layers = [...people].map((pubkey, index) => `var(--buzz-${pubkey}) ${index * 20}px 0 / 16px 16px no-repeat`);
    return `[data-sidebar-thread-id="${threadId}"] + span .bb-thread-title::before {
      content: ""; flex: none; align-self: center; width: ${people.size * 20 - 4}px; height: 16px; margin-right: 8px;
      background: ${layers.join(", ")};
    }`;
  });
  return <style>{`:root { ${images.join(" ")} }\n${rows.join("\n")}`}</style>;
}

const DELIVERY = "data-buzz-delivery";
/** bb draws a delivery as the user's own bubble. Our lines replace it, on the other person's side. */
const ROW = `[data-timeline-row-id]:has([${DELIVERY}])`;
const DELIVERY_STYLE = `
  ${ROW} > [data-message-column] { display: none; }
`;

/** That a message came (left) or went (right), as in the side panel, which a click opens at that message. */
function MessageLine({ conversation, message, state }: {
  conversation: Conversation;
  /** Unknown for messages delivered before their ids were written into the thread. */
  message?: ThreadMessage;
  state: BuzzState;
}) {
  const panel = useAppPanel();
  const { peer } = conversation;
  const mine = message?.mine ?? false;
  const files = message?.files ?? [];
  const label = mine ? `Sent to ${peer.name}` : message?.type === "stop" ? `${peer.name} disconnected` : `Message from ${peer.name}`;
  return (
    <button
      type="button"
      title="Read it in the side panel"
      onClick={() => panel.openTab({ tab: THREAD_TAB, target: { conversation: conversation.id, message: message?.id ?? null } })}
      className={cn(
        "flex max-w-[85%] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs text-foreground hover:bg-state-hover",
        mine ? "flex-row-reverse self-end border-transparent bg-state-active" : "self-start border-border",
      )}
    >
      <Avatar person={mine ? state.me : peer} state={state} className="size-4 text-[10px]" />
      <span className="truncate">{label}</span>
      <span aria-hidden className="shrink-0 text-muted-foreground">{mine ? "↗" : "↙"}</span>
      {files.length > 0 && (
        <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
          <Icon name="Paperclip" className="size-3 shrink-0" />
          <span className="truncate">{files.join(" · ")}</span>
        </span>
      )}
    </button>
  );
}

/** Lines for the messages that arrived with this user message, or were sent just before this reply. */
function BuzzMetadata({ message }: ExperimentalMessageMetadataProps) {
  const { state } = useBuzz();
  const here = ofThread(state, message.threadId);
  const enabled = here.length > 0;
  const { items, status } = useConversationOutline(message.threadId, message.role, { enabled });
  const { data } = useRpcQuery({
    contract: rpcContract, method: "threadMessages", input: { threadId: message.threadId }, enabled,
  });
  if (!state || !data || status !== "ready") return null;
  const index = items.findIndex((item) => item.id === message.id);
  if (index < 0) return null;
  const { preview } = items[index]!;
  const incoming = message.role === "user";
  if (incoming && !preview.startsWith(HEADING)) return null;
  const previous = items[index - 1]?.messageSeq ?? 0;
  const refs: string[] = preview.match(/#[0-9a-f]+/g) ?? [];
  const lines = data.flatMap((m) => {
    const conversation = here.find((c) => c.id === m.conversationId);
    const shown = incoming
      ? !m.mine && refs.includes(`#${m.id.slice(0, REF_LENGTH)}`)
      : m.turnId !== null && m.turnId === message.turnId && m.afterSeq! >= previous && m.afterSeq! < message.messageSeq;
    return conversation && shown ? [<MessageLine key={m.id} conversation={conversation} message={m} state={state} />] : [];
  });
  if (incoming && lines.length === 0) {
    const conversation = here.find((c) => preview.startsWith(`${HEADING}${c.peer.name} `));
    if (conversation) lines.push(<MessageLine key={conversation.id} conversation={conversation} state={state} />);
  }
  if (lines.length === 0) return null;
  return (
    <span {...(incoming ? { [DELIVERY]: "" } : {})} className="flex w-full min-w-0 flex-col gap-1.5 py-1">
      {lines}
    </span>
  );
}

let setRowStatus: PluginContentScriptContext["experimental_setThreadRowStatus"];

/** Marks threads with conversations in the sidebar and announces new ones. */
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
  return state && <SidebarPeople state={state} />;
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
    id: "deliveries",
    mount() {
      const style = document.createElement("style");
      style.textContent = DELIVERY_STYLE;
      document.head.append(style);
      return () => style.remove();
    },
  });
  app.slots.experimental_messageMetadata({ id: "messages", component: BuzzMetadata });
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
  app.composer.customize({
    id: "conversations",
    scopes: ["thread"],
    banners: [{ id: "conversations", chrome: "bare", component: RunningConversations }],
  });
});
