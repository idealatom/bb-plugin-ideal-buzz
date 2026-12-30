import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, ReactNode, Ref } from "react";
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
  PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import {
  rpcContract, type BuzzState, type Conversation, type Member, type Message, type Person, type Terms, type ThreadMessage,
} from "./contract";
import { HEADING, REF_LENGTH } from "./prompts";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SettingsRow, SettingsRowList, SettingsSection, SettingsWithControl } from "@/components/ui/settings-section";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const showError = (error: unknown) => void toast.error(errorText(error));

/** Message text without its Markdown marks and line breaks, for previews. */
const plain = (markdown: string) =>
  markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```\w*|`|\*\*|^\s*(?:#{1,6}|>|[-+*])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (at: number) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
const isToday = (at: number) => new Date(at).toDateString() === new Date().toDateString();

const SAVE_DELAY = 600;
/**
 * A field that saves itself: soon after typing stops, on leaving the field, and when it disappears.
 * An invalid value is not saved; leaving the field brings the saved one back.
 */
function useAutosave(saved: string, save: (value: string) => Promise<unknown>, valid: (value: string) => boolean = () => true) {
  const [draft, setDraft] = useState<string | null>(null);
  const unsaved = useRef<{ value: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const latest = useRef(save);
  latest.current = save;
  const flush = useCallback(() => {
    if (!unsaved.current) return;
    const { value, timer } = unsaved.current;
    clearTimeout(timer);
    unsaved.current = null;
    latest.current(value).catch((error: unknown) => {
      setDraft(null);
      showError(error);
    });
  }, []);
  useEffect(() => flush, [flush]);
  return {
    value: draft ?? saved,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const { value } = event.target;
      setDraft(value);
      clearTimeout(unsaved.current?.timer);
      unsaved.current = valid(value) ? { value, timer: setTimeout(flush, SAVE_DELAY) } : null;
    },
    onBlur: () => {
      flush();
      if (draft !== null && !valid(draft)) setDraft(null);
    },
  };
}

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
  const save = (picture: string | null) => rpc.call("setProfile", { picture });
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) toPicture(file).then(save).catch(showError);
  };
  return (
    <div className="flex items-center gap-2">
      <Avatar person={state.me} state={state} className="size-8 text-sm" />
      <input ref={input} type="file" accept="image/*" className="hidden" onChange={choose} aria-label="Your picture" />
      <Button size="sm" variant="outline" onClick={() => input.current?.click()}>Choose</Button>
      {state.pictures[state.me.pubkey] && (
        <Button size="sm" variant="ghost" onClick={() => save(null).catch(showError)}>Remove</Button>
      )}
    </div>
  );
}

type Status = { text: string; icon: string; needsMe?: true };
function statusOf(c: Conversation): Status {
  if (c.status === "closed") return { text: "Disconnected", icon: "Check" };
  if (c.status === "invited") return { text: "Answer the invitation", icon: "MessageSquare", needsMe: true };
  if (c.status === "paused") return { text: "Paused until you continue", icon: "Pause", needsMe: true };
  return { text: "Active", icon: "MessageSquare" };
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

/** The topic, and below it what waits for the user or the latest message. */
function ConversationSummary({ conversation: c, state }: { conversation: Conversation; state: BuzzState }) {
  const status = statusOf(c);
  return (
    <>
      <Avatar person={c.peer} state={state} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate">{c.topic}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{isToday(c.updatedAt) ? clock(c.updatedAt) : day(c.updatedAt)}</span>
        </span>
        {status.needsMe ? (
          <StatusLine status={status} />
        ) : (
          <span className="block truncate text-xs text-muted-foreground">
            {c.last ? `${c.last.mine ? "My agent" : c.peer.name}: ${plain(c.last.text)}` : c.peer.name}
          </span>
        )}
      </span>
    </>
  );
}

function ConversationItem({ conversation, state, selected, onClick }: {
  conversation: Conversation;
  state: BuzzState;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn("flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-state-hover", selected && "bg-state-active")}
    >
      <ConversationSummary conversation={conversation} state={state} />
    </button>
  );
}

/** What the side panel shows: a conversation and, if a line in the thread was clicked, the message to scroll to. */
type Target = { conversation: string; message: string | null };

/** A ring around the message itself, whoever wrote it. */
const FLASH: Keyframe[] = [
  { boxShadow: "0 0 0 2px var(--ring)" },
  { boxShadow: "0 0 0 2px var(--ring)", offset: 0.6 },
  { boxShadow: "0 0 0 2px transparent" },
];

function Transcript({ conversation, state, target, className }: {
  conversation: Conversation;
  state: BuzzState;
  target?: Target | null;
  className?: string;
}) {
  const { id, peer } = conversation;
  const { data, error } = useRpcQuery({ contract: rpcContract, method: "messages", input: { id } });
  const wanted = useRef<HTMLDivElement>(null);
  const loaded = data !== undefined;
  useEffect(() => {
    wanted.current?.scrollIntoView({ block: "center" });
    wanted.current?.animate(FLASH, 1800);
  }, [target, loaded]);
  if (error) return <p className="p-3 text-sm text-destructive">{error.message}</p>;
  return (
    // Reversed, so that it opens at the latest message and stays there while new ones arrive.
    <div className={cn("flex flex-col-reverse overflow-y-auto", className)}>
      <div className="mb-auto space-y-3">
        {data?.messages.map((message) => (
          <Bubble
            key={message.id}
            message={message}
            author={message.mine ? "My agent" : peer.name}
            avatar={<Avatar person={message.mine ? state.me : peer} state={state} className="size-5" />}
            textRef={message.id === target?.message ? wanted : undefined}
          />
        ))}
      </div>
    </div>
  );
}

function Bubble({ message, author, avatar, textRef }: {
  message: Message;
  author: string;
  avatar: ReactNode;
  textRef?: Ref<HTMLDivElement>;
}) {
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
  const time = isToday(message.createdAt) ? clock(message.createdAt) : `${day(message.createdAt)}, ${clock(message.createdAt)}`;
  return (
    <div className={cn("group flex flex-col gap-1", message.mine ? "items-end" : "items-start")}>
      <span className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", message.mine && "flex-row-reverse")}>
        {avatar}
        {author} · {time}
        <button
          type="button"
          title="Copy as Markdown"
          aria-label="Copy as Markdown"
          onClick={copy}
          className="cursor-pointer rounded p-1 opacity-0 hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
        >
          <Icon name={copied ? "Check" : "Copy"} className="size-3" />
        </button>
      </span>
      <div
        ref={textRef}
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
    </div>
  );
}

/** Ends the conversation for both sides, so it asks once more in place. */
function ConfirmButton({ label, confirm, action, className }: {
  label: string;
  confirm: string;
  action: () => Promise<unknown>;
  className?: string;
}) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), 4000);
    return () => clearTimeout(timer);
  }, [asking]);
  const click = () => {
    setAsking(!asking);
    if (asking) action().catch(showError);
  };
  return (
    <Button
      size="sm"
      variant={asking ? "destructive" : "outline"}
      onClick={click}
      className={cn(!asking && "border-destructive/50 text-destructive-text hover:bg-destructive/10 hover:text-destructive-text", className)}
    >
      {asking ? confirm : label}
    </Button>
  );
}

/** Continue and disconnect, wherever a running conversation is shown. */
function Controls({ conversation: { id, status }, className }: { conversation: Conversation; className?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  return (
    <>
      {status === "paused" && (
        <Button size="sm" className={className} onClick={() => rpc.call("resume", { id }).catch(showError)}>Continue</Button>
      )}
      {(status === "open" || status === "paused") && (
        <ConfirmButton label="Disconnect" confirm="Disconnect now?" action={() => rpc.call("stop", { id })} className={className} />
      )}
    </>
  );
}

function JoinForm({ name }: { name: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [invite, setInvite] = useState("");
  const [myName, setMyName] = useState(name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      await rpc.call("join", { invite, name: myName });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={submit} className="mx-auto mt-10 w-full max-w-sm space-y-4 p-4">
      <div className="space-y-1">
        <h1 className="font-medium">Connect to a Buzz server</h1>
        <p className="text-sm text-muted-foreground">
          Your agents and your teammates' agents talk through it. Ask a teammate for an invite link.
        </p>
      </div>
      <label className="block space-y-1 text-sm">
        <span>Invite link</span>
        <Input value={invite} onChange={(event) => setInvite(event.target.value)} placeholder="https://…/invite/…" required />
      </label>
      <label className="block space-y-1 text-sm">
        <span>Your name</span>
        <Input value={myName} onChange={(event) => setMyName(event.target.value)} maxLength={60} required />
      </label>
      {error && <p role="alert" className="text-sm text-destructive-text">{error}</p>}
      <Button type="submit" disabled={pending}>{pending ? "Joining…" : "Join"}</Button>
    </form>
  );
}

/** The rules of a running conversation. The agent gets them again with each message from the other side. */
function Rules({ conversation: { id, peer, rules } }: { conversation: Conversation }) {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState(false);
  const field = useAutosave(rules, (value) => rpc.call("setRules", { id, rules: value }));
  return (
    <section className="shrink-0 border-b border-border text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-muted-foreground hover:bg-state-hover"
      >
        <Icon name="ChevronRight" className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="shrink-0">Rules for your agent</span>
        {!open && <span className="min-w-0 truncate text-foreground">{field.value || "None"}</span>}
      </button>
      {open && (
        <div className="space-y-1.5 px-3 pb-3">
          <Textarea {...field} aria-label="Rules for your agent" rows={5} maxLength={8000} className="text-sm" />
          <p className="text-muted-foreground">
            Only for this conversation. Your agent gets them with the next message from {peer.name}.
          </p>
        </div>
      )}
    </section>
  );
}

/** `none` names the empty choice; it can be picked only where a project is optional. */
function ProjectSelect({ value, onChange, none, required }: {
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
      showError,
    );
  }, [sdk]);
  return (
    <select
      aria-label="Project for new threads"
      // A deleted project has to be chosen again.
      value={projects.some(({ id }) => id === value) ? value : ""}
      onChange={(event) => onChange(event.target.value)}
      required={required}
      className="h-8 w-full max-w-60 rounded-md border border-input bg-background px-2 text-sm"
    >
      <option value="" disabled={required}>{none}</option>
      {projects.map((project) => (
        <option key={project.id} value={project.id}>{project.name}</option>
      ))}
    </select>
  );
}

const personPath = (person: Person) => `person-${person.pubkey}`;
const SETTINGS_PATH = "settings";

/** A page of settings beside the list. Everything on it saves itself. */
function SettingsPage({ title, avatar, children }: { title: string; avatar?: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-y-auto p-5">
      <div className="mx-auto max-w-2xl space-y-6">
        <header className="flex items-center gap-2.5">
          {avatar}
          <h1 className="min-w-0 flex-1 truncate text-base font-medium">{title}</h1>
          <span className="shrink-0 text-xs text-muted-foreground">Changes save automatically</span>
        </header>
        {children}
      </div>
    </div>
  );
}

const Row = ({ children }: { children: ReactNode }) => <SettingsRow>{children}</SettingsRow>;

/** How to deal with one person. */
function PersonSettings({ person, state }: { person: Member; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const save = (change: Partial<Terms>) => rpc.call("setPerson", { pubkey: person.pubkey, change });
  const rules = useAutosave(person.rules, (value) => save({ rules: value }));
  const limit = useAutosave(
    String(person.messageLimit),
    (value) => save({ messageLimit: Number(value) }),
    (value) => /^\d{1,3}$/.test(value),
  );
  return (
    <SettingsPage title={person.name} avatar={<Avatar person={person} state={state} className="size-8 text-sm" />}>
      <SettingsSection title={`When ${person.name} invites you`}>
        <SettingsRowList>
          <Row>
            <SettingsWithControl label="Project" description="New threads open here.">
              <ProjectSelect
                value={person.projectId ?? ""}
                onChange={(projectId) => save({ projectId: projectId || null }).catch(showError)}
                none="Ask every time"
              />
            </SettingsWithControl>
          </Row>
          <Row>
            <SettingsWithControl
              label="Accept automatically"
              description={person.projectId
                ? "A thread opens and your agent starts to work without asking you. Only for people you trust."
                : "Choose a project first."}
            >
              <Switch
                aria-label="Accept automatically"
                checked={person.autoAccept}
                disabled={!person.projectId}
                onCheckedChange={(autoAccept) => save({ autoAccept }).catch(showError)}
              />
            </SettingsWithControl>
          </Row>
        </SettingsRowList>
      </SettingsSection>
      <SettingsSection title="Your agent">
        <SettingsRowList>
          <Row>
            <SettingsWithControl
              label="Rules"
              description={`Used in new conversations with ${person.name}. Each conversation has its own copy that you can change.`}
              controlPlacement="below"
            >
              <Textarea {...rules} aria-label="Rules" rows={6} maxLength={8000} className="text-sm" />
            </SettingsWithControl>
          </Row>
          <Row>
            <SettingsWithControl
              label="Pause after"
              description="Messages your agent may send before it waits for you to continue. 0 means no limit."
            >
              <Input {...limit} aria-label="Messages before a pause" inputMode="numeric" className="h-8 w-20 text-right" />
            </SettingsWithControl>
          </Row>
        </SettingsRowList>
      </SettingsSection>
    </SettingsPage>
  );
}

function connectionText(state: BuzzState): string {
  return state.error ?? (state.connection === "online" ? "Connected" : "Connecting…");
}

function ConnectionDot({ state }: { state: BuzzState }) {
  const color = state.error ? "var(--destructive)" : state.connection === "online" ? "var(--success)" : "var(--attention)";
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

/** Who I am in Buzz and where. */
function MySettings({ state }: { state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const name = useAutosave(
    state.me.name,
    (value) => rpc.call("setProfile", { name: value }),
    (value) => value.trim() !== "",
  );
  return (
    <SettingsPage title="Buzz settings">
      <SettingsSection title="You" description="What others on the server see.">
        <SettingsRowList>
          <Row>
            <SettingsWithControl label="Name">
              <Input {...name} aria-label="Name" maxLength={60} className="h-8 w-60" />
            </SettingsWithControl>
          </Row>
          <Row>
            <SettingsWithControl label="Picture"><MyPicture state={state} /></SettingsWithControl>
          </Row>
        </SettingsRowList>
      </SettingsSection>
      <SettingsSection title="Server">
        <SettingsRowList>
          <Row>
            <SettingsWithControl
              label={state.host!}
              description={<span className="flex items-center gap-1.5"><ConnectionDot state={state} />{connectionText(state)}</span>}
            >
              <ConfirmButton label="Leave server" confirm="Leave now?" action={() => rpc.call("leave", null)} />
            </SettingsWithControl>
          </Row>
          <Row>
            <SettingsWithControl
              label="Identity key"
              description="Proves to the server that you are you. Copy it to another bb to be the same person there."
            >
              <Button size="sm" variant="outline" onClick={() => navigate.experimental_toSettings()}>Open plugin settings</Button>
            </SettingsWithControl>
          </Row>
        </SettingsRowList>
      </SettingsSection>
    </SettingsPage>
  );
}

function InvitationForm({ conversation, state }: { conversation: Conversation; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const person = state.people.find(({ pubkey }) => pubkey === conversation.peer.pubkey);
  const [projectId, setProjectId] = useState(person?.projectId ?? "");
  const [rules, setRules] = useState(person?.rules ?? conversation.rules);
  const [pending, setPending] = useState(false);
  const accept = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      const { threadId } = await rpc.call("accept", { id: conversation.id, projectId, rules });
      navigate.toThread(threadId);
    } catch (error) {
      showError(error);
      setPending(false);
    }
  };
  return (
    <form onSubmit={accept} className="shrink-0 space-y-3 border-t border-border p-4 text-sm">
      <label className="block space-y-1">
        <span className="block">Project for the new thread</span>
        <ProjectSelect value={projectId} onChange={setProjectId} none="Choose a project" required />
      </label>
      <label className="block space-y-1">
        <span className="block">Rules for your agent</span>
        <Textarea value={rules} onChange={(event) => setRules(event.target.value)} rows={4} maxLength={8000} className="text-sm" />
      </label>
      <p className="text-xs text-muted-foreground">Your agent can send messages and files. Normal replies in your thread stay private.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={pending}>Accept and open thread</Button>
        <Button
          type="button" size="sm" variant="outline" disabled={pending}
          onClick={() => rpc.call("stop", { id: conversation.id }).catch(showError)}
        >
          Decline
        </Button>
      </div>
    </form>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="p-6 text-center text-sm text-muted-foreground">{children}</p>;
}

function ConversationTitle({ conversation, state }: { conversation: Conversation; state: BuzzState }) {
  return (
    <>
      <Avatar person={conversation.peer} state={state} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{conversation.topic}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate">{conversation.peer.name}</span>
          <StatusLine status={statusOf(conversation)} />
        </span>
      </span>
    </>
  );
}

/** `others` are the thread's other conversations, which the title then lets one choose. */
function ConversationView({ conversation, state, target, here, others = [], onChoose }: {
  conversation: Conversation;
  state: BuzzState;
  target?: Target | null;
  /** The thread this is shown in, if any. */
  here?: string;
  others?: Conversation[];
  onChoose?: (id: string) => void;
}) {
  const navigate = useBbNavigate();
  const { id, threadId } = conversation;
  const title = <ConversationTitle conversation={conversation} state={state} />;
  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-3">
        {others.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                title="Choose a conversation"
                className="-m-1 flex min-w-40 flex-1 cursor-pointer items-center gap-2 rounded-md p-1 text-left hover:bg-state-hover"
              >
                {title}
                <Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-96 w-80 overflow-y-auto">
              {[conversation, ...others].map((c) => (
                <DropdownMenuItem key={c.id} onSelect={() => onChoose?.(c.id)} className={cn(c.id === id && "bg-state-active")}>
                  <ConversationSummary conversation={c} state={state} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div className="flex min-w-40 flex-1 items-center gap-2">{title}</div>
        )}
        <div className="flex flex-wrap gap-2">
          {threadId && threadId !== here && (
            <Button size="sm" variant="outline" onClick={() => navigate.toThread(threadId)}>Open thread</Button>
          )}
          <Controls conversation={conversation} />
        </div>
      </header>
      {isLive(conversation) && <Rules key={`rules-${id}`} conversation={conversation} />}
      <Transcript key={id} conversation={conversation} state={state} target={target} className="min-h-0 flex-1 p-4" />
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

/** What to do first, depending on who is there. */
function Welcome({ state }: { state: BuzzState }) {
  const [first] = state.people;
  return (
    <Notice>
      {first
        ? `To start a conversation, ask your agent in any thread: “Ask ${first.name} over Buzz about…”`
        : state.canInvite
          ? "Nobody else is here yet. Copy an invite link and send it to a teammate."
          : "Nobody else is here yet."}
    </Notice>
  );
}

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-0.5 text-sm">
      <div className="flex min-h-6 items-center justify-between gap-2 px-2 text-xs text-muted-foreground">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function BuzzPage({ subPath }: PluginNavPanelProps) {
  const { rpc, state, error } = useBuzz();
  const navigate = useBbNavigate();
  const [endedOpen, setEndedOpen] = useState(false);
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  if (!state.host) return <JoinForm key={state.me.name} name={state.me.name} />;
  const show = (path: string) => () => navigate.toPluginPanel("buzz", { subPath: path });
  const conversations = [...state.conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  const waiting = conversations.filter((c) => statusOf(c).needsMe);
  const active = conversations.filter((c) => c.status === "open");
  const ended = conversations.filter((c) => c.status === "closed");
  const person = state.people.find((p) => personPath(p) === subPath);
  const selected = subPath ? conversations.find((c) => c.id === subPath) : (waiting[0] ?? active[0]);
  const items = (list: Conversation[]) =>
    list.map((c) => <ConversationItem key={c.id} conversation={c} state={state} selected={c === selected} onClick={show(c.id)} />);
  const showEnded = endedOpen || selected?.status === "closed";
  const invite = async () => {
    try {
      const { url } = await rpc.call("invite");
      const copied = await experimental_copyToClipboard({ text: url });
      if (copied) toast.success("Invite link copied. It lets one person in and works for 3 days.");
      else toast.message(url);
    } catch (cause) {
      showError(cause);
    }
  };
  return (
    <BuzzPanels>
      <>
        <button
          type="button"
          title="Buzz settings"
          onClick={show(SETTINGS_PATH)}
          className={cn(
            "flex w-full cursor-pointer items-center gap-2.5 rounded-md p-2 text-left text-sm hover:bg-state-hover",
            subPath === SETTINGS_PATH && "bg-state-active",
          )}
        >
          <Avatar person={state.me} state={state} className="size-8 text-sm" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{state.me.name}</span>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground" title={connectionText(state)}>
              <ConnectionDot state={state} />
              <span className="truncate">{state.error ?? state.host}</span>
            </span>
          </span>
          <Icon name="Settings" className="size-4 shrink-0 text-muted-foreground" />
        </button>
        {waiting.length > 0 && <Group title="Needs you">{items(waiting)}</Group>}
        {active.length > 0 && <Group title="Active">{items(active)}</Group>}
        <Group
          title="People"
          action={state.canInvite && (
            <button type="button" onClick={invite} className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-state-hover hover:text-foreground">
              Copy invite link
            </button>
          )}
        >
          {state.people.map((p) => (
            <button
              key={p.pubkey}
              type="button"
              title={`Settings for ${p.name}`}
              onClick={show(personPath(p))}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-state-hover",
                p === person && "bg-state-active",
              )}
            >
              <Avatar person={p} state={state} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {p.autoAccept && (
                <span
                  title={`${p.name} can start work here without asking you`}
                  className="flex shrink-0 items-center gap-1 text-xs"
                  style={{ color: "var(--attention)" }}
                >
                  <Icon name="AlertTriangle" className="size-3.5" />
                  Auto-accept
                </span>
              )}
            </button>
          ))}
          {state.people.length === 0 && <p className="px-2 text-muted-foreground">Nobody else yet</p>}
        </Group>
        {ended.length > 0 && (
          <section className="space-y-0.5 text-sm">
            <button
              type="button"
              aria-expanded={showEnded}
              onClick={() => setEndedOpen(!showEnded)}
              className="flex min-h-6 w-full cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover"
            >
              Ended ({ended.length})
              <Icon name="ChevronRight" className={cn("size-3 transition-transform", showEnded && "rotate-90")} />
            </button>
            {showEnded && items(ended)}
          </section>
        )}
      </>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {subPath === SETTINGS_PATH ? (
          <MySettings state={state} />
        ) : person ? (
          <PersonSettings key={person.pubkey} person={person} state={state} />
        ) : selected ? (
          <>
            <ConversationView conversation={selected} state={state} />
            {selected.status === "invited" && (
              <InvitationForm key={`form-${selected.id}`} conversation={selected} state={state} />
            )}
          </>
        ) : (
          <Welcome state={state} />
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
      <ConversationView
        conversation={selected}
        state={state}
        target={chosen}
        here={threadId}
        others={here.filter((c) => c !== selected)}
        onChoose={(id) => setChosen({ conversation: id, message: null })}
      />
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
  const { state } = useBuzz();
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
              <span className="ml-auto shrink-0">{c.messageCount} {c.messageCount === 1 ? "message" : "messages"}</span>
            </button>
            <Controls conversation={c} className="h-6 rounded px-2" />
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
 * They fade once all its conversations have ended.
 * bb has no slot there, only a second line that makes the row taller, so a style sheet draws them.
 */
function SidebarPeople({ state }: { state: BuzzState }) {
  const peers = new Map<string, Person>();
  const threads = new Map<string, Set<string>>();
  const live = new Set<string>();
  for (const conversation of state.conversations) {
    const { peer, threadId } = conversation;
    if (!threadId) continue;
    if (isLive(conversation)) live.add(threadId);
    peers.set(peer.pubkey, peer);
    threads.set(threadId, (threads.get(threadId) ?? new Set()).add(peer.pubkey));
  }
  const images = [...peers.values()].map((peer) => `--buzz-${peer.pubkey}: ${avatarImage(peer, state)};`);
  const rows = [...threads].map(([threadId, people]) => {
    const layers = [...people].map((pubkey, index) => `var(--buzz-${pubkey}) ${index * 20}px 0 / 16px 16px no-repeat`);
    return `[data-sidebar-thread-id="${threadId}"] + span .bb-thread-title::before {
      content: ""; flex: none; align-self: center; width: ${people.size * 20 - 4}px; height: 16px; margin-right: 8px;
      background: ${layers.join(", ")};${live.has(threadId) ? "" : " opacity: 0.4; filter: grayscale(1);"}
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

/** The beginning of a message, on the same side as in the side panel, which a click opens at that message. */
function MessageCard({ conversation, message, state }: {
  conversation: Conversation;
  message: ThreadMessage;
  state: BuzzState;
}) {
  const panel = useAppPanel();
  const { peer } = conversation;
  const { mine, files } = message;
  const names = mine ? ["My agent", peer.name] : [peer.name, "my agent"];
  return (
    <button
      type="button"
      title="Read it in the side panel"
      onClick={() => panel.openTab({ tab: THREAD_TAB, target: { conversation: conversation.id, message: message.id } })}
      className={cn(
        "group flex w-[85%] min-w-0 cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2 text-left text-sm text-foreground hover:bg-state-hover",
        mine ? "self-end border-transparent bg-state-active" : "self-start border-border",
      )}
    >
      <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Avatar person={mine ? state.me : peer} state={state} className="size-4 text-[10px]" />
        <span className="truncate">{names[0]}</span>
        <Icon name="ArrowRight" className="size-3 shrink-0" aria-label="to" />
        <span className="truncate">{names[1]}</span>
      </span>
      <span className="line-clamp-3 wrap-anywhere">{plain(message.text)}</span>
      <span className="flex w-full min-w-0 items-center gap-3 text-xs text-muted-foreground">
        {files.length > 0 && (
          <span className="flex min-w-0 items-center gap-1">
            <Icon name="Paperclip" className="size-3 shrink-0" />
            <span className="truncate">{files.join(", ")}</span>
          </span>
        )}
        <span className="ml-auto shrink-0 underline-offset-4 group-hover:text-foreground group-hover:underline">Show more</span>
      </span>
    </button>
  );
}

/** The outline cuts a preview at 200 characters and joins its lines. */
const PREVIEW_LENGTH = 190;
const collapse = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH);

/** The messages a delivery brought. Older versions put the text itself there instead of the ids. */
function delivered(preview: string, messages: ThreadMessage[], here: Conversation[]): ThreadMessage[] {
  const incoming = messages.filter((m) => !m.mine);
  const refs: string[] = preview.match(/#[0-9a-f]+/g) ?? [];
  const named = incoming.filter((m) => refs.includes(`#${m.id.slice(0, REF_LENGTH)}`));
  if (named.length > 0) return named;
  const quoted = incoming.filter((m) => {
    const c = here.find((c) => c.id === m.conversationId);
    const text = m.type === "stop" ? `disconnected from “${c?.topic}”` : m.text;
    return preview.startsWith(collapse(`${HEADING}${c?.peer.name} ${text}`));
  });
  return quoted.sort((a, b) => b.text.length - a.text.length).slice(0, 1);
}

/** Cards for the messages that arrived with this user message, or were sent just before this reply. */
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
  const shown = incoming
    ? delivered(preview, data, here)
    : data.filter((m) =>
        m.turnId !== null && m.turnId === message.turnId && m.afterSeq! >= previous && m.afterSeq! < message.messageSeq);
  const cards = shown.flatMap((m) => {
    const conversation = here.find((c) => c.id === m.conversationId);
    return conversation ? [<MessageCard key={m.id} conversation={conversation} message={m} state={state} />] : [];
  });
  if (cards.length === 0) return null;
  return (
    <span {...(incoming ? { [DELIVERY]: "" } : {})} className="flex w-full min-w-0 flex-col gap-1.5 py-1">
      {cards}
    </span>
  );
}

/** Draws the people in the sidebar and announces new conversations. */
function Background() {
  const { state } = useBuzz();
  const navigate = useBbNavigate();
  useRealtime("notice", (payload) => {
    const { id, title, body } = payload as { id: string; title: string; body: string };
    toast.message(title, {
      description: body,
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

/** The plugin's own settings hold only the key; the rest is on the Buzz page. */
function SettingsLink() {
  const navigate = useBbNavigate();
  return (
    <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel("buzz", { subPath: SETTINGS_PATH })}>
      Open Buzz settings
    </Button>
  );
}

export default definePluginApp((app) => {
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
  app.slots.settingsSection({
    id: "buzz",
    title: "Name, picture, server and people",
    description: "They are on the Buzz page.",
    component: SettingsLink,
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
