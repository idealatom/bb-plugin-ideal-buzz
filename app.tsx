import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, ReactElement, ReactNode, Ref } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_InfoList as InfoList,
  experimental_InfoSection as InfoSection,
  experimental_THREAD_INFO_SECTION_GROUPS as SECTION_GROUPS,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel as useAppPanel,
  experimental_useConversationOutline as useConversationOutline,
  experimental_useFixedTabTarget as useFixedTabTarget,
  experimental_usePluginId as usePluginId,
  experimental_useRpcQuery as useRpcQuery,
  Markdown,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
  useSdk,
  useSettings,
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
  rpcContract, type BuzzState, type Conversation, type Member, type Message, type Person, type SharedFile, type Terms, type ThreadMessage,
} from "./contract";
import { HEADING, REF_LENGTH, pauseLabel, stopLabel } from "./prompts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  SETTINGS_CARD_CLASS, SettingsRow, SettingsRowList, SettingsSection, SettingsWithControl,
} from "@/components/ui/settings-section";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const showError = (error: unknown) => void toast.error(errorText(error));

/** Message text without its Markdown marks and line breaks, for previews. */
const plain = (markdown: string) =>
  markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    // A table: without its header, one row after another.
    .replace(/^.*\|.*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t:-]*)+$/gm, "")
    .replace(/^[ \t]*\|(.*)$/gm, (_, row: string) => `${row.replace(/\|/g, " ")} ·`)
    .replace(/```\w*|`|\*\*|^\s*(?:#{1,6}|>|[-+*])\s+/gm, "")
    .replace(/\s+/g, " ")
    .replace(/ ·\s*$/, "")
    .trim();

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (at: number) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
const isToday = (at: number) => new Date(at).toDateString() === new Date().toDateString();
const messageTime = (at: number) => isToday(at) ? clock(at) : `${day(at)}, ${clock(at)}`;

const SAVE_DELAY = 600;
/**
 * A field that saves itself: soon after typing stops, on leaving the field, and when it disappears.
 * An invalid value is not saved; leaving the field brings the saved one back. What could not be saved stays in the field.
 */
function useAutosave(saved: string, save: (value: string) => Promise<unknown>, valid: (value: string) => boolean = () => true) {
  const [draft, setDraft] = useState<string | null>(null);
  const unsaved = useRef<{ value: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  /** The latest edit, saved or not. */
  const newest = useRef<object | null>(null);
  /** What went out from this field and may still come back as `saved`. */
  const own = useRef<string[]>([]);
  const latest = useRef(save);
  latest.current = save;
  const flush = useCallback(() => {
    if (!unsaved.current) return;
    const edit = unsaved.current;
    const { value, timer } = edit;
    clearTimeout(timer);
    unsaved.current = null;
    own.current.push(value.trim());
    latest.current(value).catch((error: unknown) => {
      // A value from elsewhere may have taken its place meanwhile.
      if (newest.current === edit) setDraft((draft) => draft ?? value);
      showError(error);
    });
  }, []);
  useEffect(() => flush, [flush]);
  // Only a value saved somewhere else replaces the draft: by the time our own comes back, more may have been typed.
  useEffect(() => {
    const index = own.current.indexOf(saved.trim());
    if (index >= 0) own.current.splice(0, index + 1);
    else if (!unsaved.current) setDraft(null);
  }, [saved]);
  return {
    value: draft ?? saved,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const { value } = event.target;
      setDraft(value);
      clearTimeout(unsaved.current?.timer);
      newest.current = unsaved.current = valid(value) ? { value, timer: setTimeout(flush, SAVE_DELAY) } : null;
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

/** Who wrote a message to whom. */
function Route({ mine, peer, state }: { mine: boolean; peer: Person; state: BuzzState }) {
  const me = { person: state.me, name: "My agent" };
  const other = { person: peer, name: peer.name };
  const [from, to] = mine ? [me, other] : [other, me];
  return (
    <>
      <Avatar person={from.person} state={state} className="size-5 text-[11px]" />
      <span className="truncate">{from.name}</span>
      <Icon name="ArrowRight" className="size-3 shrink-0" aria-label="to" />
      <Avatar person={to.person} state={state} className="size-5 text-[11px]" />
      <span className="truncate">{to.name}</span>
    </>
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

type Status = { text: string; color: string; needsMe?: true; namesPeer?: true };
const QUIET = "var(--muted-foreground)";
function statusOf(c: Conversation, state: BuzzState): Status {
  if (c.status === "closed") return { text: "Disconnected", color: QUIET };
  if (c.host !== state.host) return { text: `Waits on ${c.host}`, color: QUIET };
  if (c.status === "invited") return { text: "Answer the invitation", color: "var(--attention)", needsMe: true };
  if (c.manualPause) {
    const label = c.peerPaused ? "Both paused" : "You paused";
    return { text: c.waiting ? `${label} · ${c.waiting} waiting` : label, color: QUIET };
  }
  if (c.status === "paused") return { text: c.peerPaused ? "Both paused · Waiting for you" : "Waiting for you", color: "var(--attention)", needsMe: true };
  if (c.peerPaused) return { text: `${c.peer.name} paused`, color: QUIET, namesPeer: true };
  if (c.progress === "mine") return { text: "My agent is working", color: "oklch(70% .15 250)" };
  const theirs = "oklch(70% .15 300)";
  if (c.progress === "theirs") return { text: `${c.peer.name}'s agent is working`, color: theirs, namesPeer: true };
  if (c.progress === "delivered") return { text: `Delivered to ${c.peer.name}`, color: theirs, namesPeer: true };
  if (c.progress === "sent") return { text: `Sent to ${c.peer.name}`, color: theirs, namesPeer: true };
  if (state.connection !== "online") return { text: "No connection", color: QUIET };
  return { text: "Connected", color: "var(--success)" };
}

/** bb's own tooltip, the theme colors it. The system's one, from `title`, does not show up in the app. */
function Tip({ text, align, children }: { text: string | undefined; align?: "start"; children: ReactElement }) {
  if (!text) return children;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent align={align} className="whitespace-pre-line">{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function Dot({ color }: { color: string }) {
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

function StatusLine({ status: { text, color, needsMe } }: { status: Status }) {
  return (
    <span
      className={cn("flex items-center gap-1.5 text-xs", needsMe && "font-medium")}
      style={{ color: `color-mix(in oklab, ${color} 70%, ${QUIET})` }}
    >
      <Dot color={color} />
      <span className="truncate">{text}</span>
    </span>
  );
}

function EventLabel({ message, peer, compact }: {
  message: Pick<Message, "mine" | "type" | "text">;
  peer: Person;
  compact?: boolean;
}) {
  const who = message.mine ? "You" : peer.name;
  const stopped = message.type === "stop";
  const paused = message.type === "pause";
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <Icon name={stopped ? "ideal-buzz/disconnect" : paused ? "Pause" : "Play"} className="size-3.5 shrink-0" />
      <span className={compact ? "truncate" : "font-medium wrap-anywhere"}>
        {stopped ? stopLabel(who, message.text) : pauseLabel(who, paused)}
      </span>
    </span>
  );
}

/** The topic, and below it what waits for the user or the latest message. */
function ConversationSummary({ conversation: c, state }: { conversation: Conversation; state: BuzzState }) {
  const status = statusOf(c, state);
  return (
    <>
      <Avatar person={c.peer} state={state} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate">{c.topic}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{isToday(c.updatedAt) ? clock(c.updatedAt) : day(c.updatedAt)}</span>
        </span>
        {status.needsMe || (isLive(c) && (c.manualPause || c.peerPaused)) ? (
          <StatusLine status={status} />
        ) : c.last && isEvent(c.last) ? (
          <EventLabel message={c.last} peer={c.peer} compact />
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
  const navigate = useBbNavigate();
  const { threadId } = conversation;
  return (
    <div className={cn("flex items-center rounded-md hover:bg-state-hover", selected && "bg-state-active")}>
      <button type="button" onClick={onClick} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left">
        <ConversationSummary conversation={conversation} state={state} />
      </button>
      {threadId && (
        <Tip text="Open thread">
          <button
            type="button"
            aria-label="Open thread"
            onClick={() => navigate.toThread(threadId)}
            className="mr-1 shrink-0 cursor-pointer rounded-md p-1.5 text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="ArrowUpRight" className="size-4" />
          </button>
        </Tip>
      )}
    </div>
  );
}

/** What the side panel shows: a conversation and, if a line in the thread was clicked, the message to scroll to. */
type Target = { conversation: string; message: string | null };

/** The message lights up, whoever wrote it, and goes back to its own color. */
const LIT = "color-mix(in oklab, var(--foreground) 28%, var(--background))";
const FLASH: Keyframe[] = [{ backgroundColor: LIT, offset: 0 }, { backgroundColor: LIT, offset: 0.35 }];

const isEvent = ({ type }: Pick<Message, "type">) => type === "stop" || type === "pause" || type === "resume";

/** The same divider in the transcript and the thread. */
function ConversationEvent({ message, peer }: { message: Message; peer: Person }) {
  return (
    <span className="flex w-full items-center gap-2 py-1.5 text-center text-xs">
      <span className="h-px min-w-3 flex-1 bg-border" />
      <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5">
        <EventLabel message={message} peer={peer} />
        <time dateTime={new Date(message.createdAt).toISOString()} className="whitespace-nowrap text-subtle-foreground">
          {messageTime(message.createdAt)}
        </time>
      </span>
      <span className="h-px min-w-3 flex-1 bg-border" />
    </span>
  );
}

function Transcript({ conversation, state, target, className }: {
  conversation: Conversation;
  state: BuzzState;
  target?: Target | null;
  className?: string;
}) {
  const { id, peer } = conversation;
  const { data, error } = useRpcQuery({ contract: rpcContract, method: "messages", input: { id } });
  const list = useRef<HTMLDivElement>(null);
  const wanted = useRef<HTMLDivElement>(null);
  const loaded = data?.messages.some(({ id }) => id === target?.message) ?? false;
  useEffect(() => {
    const message = wanted.current;
    if (!list.current || !message) return;
    const view = list.current;
    // Watched while it is lit: images below it appear a moment later and push it up.
    const reveal = new ResizeObserver(() => {
      const { top, bottom } = view.getBoundingClientRect();
      const start = message.getBoundingClientRect().top;
      // The light is enough when the message's first line is already in view.
      if (start < top || start + 32 > bottom) message.scrollIntoView({ block: "start" });
    });
    reveal.observe(view.firstElementChild!);
    message.animate(FLASH, { duration: 2000, easing: "ease-out" }).onfinish = () => reveal.disconnect();
    return () => reveal.disconnect();
  }, [target, loaded]);
  if (error) return <p className="p-3 text-sm text-destructive">{error.message}</p>;
  return (
    // Reversed, so that it opens at the latest message and stays there while new ones arrive.
    <div ref={list} className={cn("flex flex-col-reverse overflow-y-auto", className)}>
      <div className="mb-auto space-y-3">
        {data?.messages.map((message) => (
          <Bubble
            key={message.id}
            message={message}
            threadId={conversation.threadId}
            peer={peer}
            state={state}
            textRef={message.id === target?.message ? wanted : undefined}
          />
        ))}
      </div>
    </div>
  );
}

function fileSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const isImage = ({ name }: SharedFile) => /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(name);
const label = ({ name }: SharedFile) => `[${name.replace(/[[\]\\]/g, "\\$&")}]`;
const fileUrl = (hostId: string, path: string) =>
  `/api/v1/hosts/${encodeURIComponent(hostId)}/files/${path.split(/[/\\]/).filter(Boolean).map(encodeURIComponent).join("/")}`;

/** The whole chip links to the copy on bb's machine. A click opens it in the side panel. */
function Files({ files, hostId }: { files: SharedFile[]; hostId: string | null }) {
  const navigate = useBbNavigate();
  if (files.length === 0) return null;
  const images = files.filter((file) => hostId && file.path && isImage(file));
  return (
    <div className="mt-2 flex flex-col items-start gap-1.5">
      {hostId && images.length > 0 && (
        <Markdown
          content={images.map((file) => `!${label(file)}(<${file.path!.replace(/[<>\\]/g, "\\$&")}>)`).join("\n")}
          experimental_document={{ threadId: null, rootPath: "/", target: { kind: "host", hostId, path: images[0]!.path! } }}
        />
      )}
      {files.filter((file) => !images.includes(file)).map((file, index) => {
        const { name, size, path } = file;
        const target = hostId && path ? { kind: "host" as const, hostId, path } : null;
        return (
          <Tip key={index} text={!path ? "Not downloaded yet" : !hostId ? "Machine unavailable" : undefined}>
            <a
              href={target ? fileUrl(target.hostId, target.path) : undefined}
              onClick={(event) => {
                if (!target) return;
                event.preventDefault();
                event.stopPropagation();
                navigate.experimental_openFilePreview({ target, location: null });
              }}
              className={cn(
                "flex max-w-full items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm",
                target && "cursor-pointer hover:bg-state-hover",
              )}
            >
              <Icon name="Paperclip" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className={cn("min-w-0 wrap-anywhere", !target && "text-muted-foreground")}>{name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{fileSize(size)}</span>
            </a>
          </Tip>
        );
      })}
    </div>
  );
}

/** The user's setting: whether the thread itself shows the messages, not only the side panel. */
const useMessagesInThread = () => useSettings().values?.messagesInThread !== false;

const BUBBLE_BUTTON =
  "cursor-pointer rounded p-1 opacity-0 hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100";
const EVENT_BUTTON = "w-full cursor-pointer rounded-md hover:bg-state-hover";

/** Goes to the message's card in the thread. The thread is searched for it only after a click. */
function ShowInThread({ message, threadId, state, children }: {
  message: Message;
  threadId: string;
  state: BuzzState;
  children?: ReactNode;
}) {
  const navigate = useBbNavigate();
  const [going, setGoing] = useState(false);
  const { data } = useRpcQuery({ contract: rpcContract, method: "threadMessages", input: { threadId }, enabled: going });
  const card = going ? data?.find((m) => m.id === message.id) : undefined;
  const anchor = card?.afterMessageId ? data?.find((m) => m.id === card.afterMessageId) : card;
  const { items, status } = useConversationOutline(threadId, anchor?.mine ? "assistant" : "user", { enabled: going && !!anchor });
  useEffect(() => {
    if (!going || !data || (anchor && status === "loading")) return;
    setGoing(false);
    const place = anchor && items.find((item) => {
      if (!anchor.mine) return delivered(item.preview, data, ofThread(state, threadId)).some((m) => m.id === anchor.id);
      return anchor.afterSeq !== null && item.messageSeq > anchor.afterSeq;
    });
    if (place) navigate.toThread(threadId, { messageSeq: place.messageSeq });
    else toast.error("The thread does not show this message");
  }, [going, status, data, items, anchor, threadId, state, navigate]);
  return (
    <Tip text="Show in the thread">
      <button
        type="button" aria-label={children ? undefined : "Show in the thread"} onClick={() => setGoing(true)}
        className={children ? EVENT_BUTTON : BUBBLE_BUTTON}
      >
        {children ?? <Icon name="ArrowUpRight" className="size-3" />}
      </button>
    </Tip>
  );
}

function Bubble({ message, peer, threadId, state, textRef }: {
  message: Message;
  threadId: string | null;
  peer: Person;
  state: BuzzState;
  textRef?: Ref<HTMLDivElement>;
}) {
  const messagesInThread = useMessagesInThread();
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
  const inThread = threadId !== null && messagesInThread;
  if (isEvent(message)) {
    const event = <ConversationEvent message={message} peer={peer} />;
    return (
      <div ref={textRef} className="rounded-md">
        {inThread && (!message.mine || message.type !== "stop")
          ? <ShowInThread message={message} threadId={threadId} state={state}>{event}</ShowInThread>
          : event}
        <Files files={message.files} hostId={state.machine} />
      </div>
    );
  }
  return (
    <div className={cn("group flex flex-col gap-1", message.mine ? "items-end" : "items-start")}>
      <span className="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground">
        <Route mine={message.mine} peer={peer} state={state} />
        <span className="shrink-0">· {messageTime(message.createdAt)}</span>
        <span className={cn("flex shrink-0", message.mine && "order-first")}>
          <Tip text="Copy as Markdown">
            <button type="button" aria-label="Copy as Markdown" onClick={copy} className={BUBBLE_BUTTON}>
              <Icon name={copied ? "Check" : "Copy"} className="size-3" />
            </button>
          </Tip>
          {inThread && <ShowInThread message={message} threadId={threadId} state={state} />}
        </span>
      </span>
      <div
        ref={textRef}
        className={cn(
          // Scrolling to a message keeps the line above it in view.
          "max-w-[85%] scroll-mt-10 rounded-lg border border-border px-3 py-2 text-sm",
          message.mine ? "bg-secondary" : "bg-card",
        )}
      >
        <Markdown content={message.text} />
        <Files files={message.files} hostId={state.machine} />
      </div>
    </div>
  );
}

/** For what cannot be undone: asks once more in place. */
function ConfirmButton({ icon, label, confirm, action, className }: {
  icon: string;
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
      <Icon name={icon} />
      {asking ? confirm : label}
    </Button>
  );
}

/** What the user can do with a running conversation, wherever it is shown. */
function Controls({ conversation: c, state, className }: { conversation: Conversation; state: BuzzState; className?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  const { id, host } = c;
  if (!isLive(c)) return null;
  if (host && host !== state.host) {
    return (
      <Button size="sm" variant="outline" className={className} onClick={() => rpc.call("activate", { host }).catch(showError)}>
        <Icon name="Plug02" /> Switch to this server
      </Button>
    );
  }
  return (
    <>
      {c.status === "paused" && !c.manualPause && (
        <Tip text={`Passes the message from ${c.peer.name} on to your agent`}>
          <Button size="sm" className={className} onClick={() => rpc.call("resume", { id }).catch(showError)}>
            <Icon name="Play" /> Continue
          </Button>
        </Tip>
      )}
      <Tip text={c.manualPause ? "Send all waiting messages to your agent together" : "Hold incoming messages in Buzz until you resume. The other person sees the pause."}>
        <Button
          size="sm" variant={c.manualPause ? "default" : "outline"} className={className} disabled={pending}
          onClick={() => {
            setPending(true);
            void rpc.call("setPaused", { id, paused: !c.manualPause }).catch(showError).finally(() => setPending(false));
          }}
        >
          <Icon name={c.manualPause ? "Play" : "Pause"} /> {c.manualPause ? "Resume" : "Pause"}
        </Button>
      </Tip>
      <ConfirmButton
        icon="ideal-buzz/disconnect" label="Disconnect" confirm="Disconnect now?"
        action={() => rpc.call("stop", { id })} className={className}
      />
    </>
  );
}

/** Asks for a `name` only with the first server; later ones get the same. */
function JoinForm({ name, onClose }: { name?: string; onClose?: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [invite, setInvite] = useState("");
  const [myName, setMyName] = useState(name);
  const [pending, setPending] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      await rpc.call("join", { invite, name: myName });
      onClose?.();
    } catch (error) {
      // Not in the form: with the first server the page changes while it connects, and the form is gone.
      showError(error);
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={submit} className="max-w-sm space-y-4">
      <label className="block space-y-1 text-sm">
        <span>Invite link</span>
        <Input value={invite} onChange={(event) => setInvite(event.target.value)} placeholder="https://…/invite/…" required />
      </label>
      {myName !== undefined && (
        <label className="block space-y-1 text-sm">
          <span>Your name</span>
          <Input value={myName} onChange={(event) => setMyName(event.target.value)} maxLength={60} required />
        </label>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending}>{pending ? "Joining…" : "Join"}</Button>
        {onClose && <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>}
      </div>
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
const Row = ({ children }: { children: ReactNode }) => <SettingsRow>{children}</SettingsRow>;

/** How to deal with one person. */
function PersonSettings({ person, state }: { person: Member; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const save = (change: Partial<Terms>) => rpc.call("setPerson", { pubkey: person.pubkey, change });
  const rules = useAutosave(person.rules, (value) => save({ rules: value }));
  const limit = useAutosave(
    String(person.messageLimit),
    (value) => save({ messageLimit: Number(value) }),
    (value) => /^\d{1,9}$/.test(value),
  );
  return (
    <div className="overflow-y-auto p-5">
      <div className="mx-auto max-w-2xl space-y-6">
        <header className="flex items-center gap-2.5">
          <Avatar person={person} state={state} className="size-8 text-sm" />
          <h1 className="min-w-0 flex-1 truncate text-base font-medium">{person.name}</h1>
          <span className="shrink-0 text-xs text-muted-foreground">Changes save automatically</span>
        </header>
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
                description="After that many messages from your agent without a word from you, the next answer waits until you click Continue or write to your agent. 0 means no limit."
              >
                <Input {...limit} aria-label="Messages before a pause" inputMode="numeric" className="h-8 w-20 text-right" />
              </SettingsWithControl>
            </Row>
          </SettingsRowList>
        </SettingsSection>
      </div>
    </div>
  );
}

function connectionText(state: BuzzState): string {
  return state.error ?? (state.connection === "online" ? "Connected" : "Connecting…");
}

function ConnectionDot({ state }: { state: BuzzState }) {
  const color = state.error ? "var(--destructive)" : state.connection === "online" ? "var(--success)" : "var(--attention)";
  return <Dot color={color} />;
}

/** Leaving also ends what still runs there. */
function LeaveButton({ host, state }: { host: string; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const running = state.conversations.filter((c) => c.host === host && c.status !== "closed").length;
  return (
    <ConfirmButton
      icon="CircleX" label="Leave"
      confirm={running === 0 ? "Leave now?" : `End ${running} ${running === 1 ? "conversation" : "conversations"} and leave?`}
      action={() => rpc.call("leave", { host })}
    />
  );
}

function MyProfile() {
  const { rpc, state, error } = useBuzz();
  const name = useAutosave(
    state?.me.name ?? "",
    (value) => rpc.call("setProfile", { name: value }),
    (value) => value.trim() !== "",
  );
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  return (
    <div className={SETTINGS_CARD_CLASS}>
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
    </div>
  );
}

function Servers() {
  const { rpc, state, error } = useBuzz();
  const [adding, setAdding] = useState(false);
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  if (state.servers.length === 0) return <div className={SETTINGS_CARD_CLASS}><JoinForm name={state.me.name} /></div>;
  return (
    <div className={SETTINGS_CARD_CLASS}>
      <SettingsRowList>
        {state.servers.map((host) => (
          <Row key={host}>
            <SettingsWithControl
              label={host}
              description={host === state.host
                ? <span className="flex items-center gap-1.5"><ConnectionDot state={state} />{connectionText(state)}</span>
                : "Not active"}
            >
              <div className="flex flex-wrap gap-2">
                {host !== state.host && (
                  <Button size="sm" variant="outline" onClick={() => rpc.call("activate", { host }).catch(showError)}>
                    <Icon name="Plug02" /> Switch
                  </Button>
                )}
                <LeaveButton host={host} state={state} />
              </div>
            </SettingsWithControl>
          </Row>
        ))}
        <Row>
          {adding
            ? <JoinForm onClose={() => setAdding(false)} />
            : <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Icon name="Plus" /> Add a server</Button>}
        </Row>
      </SettingsRowList>
    </div>
  );
}

function InvitationForm({ conversation, state }: { conversation: Conversation; state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const person = state.people.find(({ pubkey }) => pubkey === conversation.peer.pubkey);
  // What the user chose here, if anything. The person may still be loading.
  const [chosenProject, setProjectId] = useState<string | null>(null);
  const [ownRules, setRules] = useState<string | null>(null);
  const projectId = chosenProject ?? person?.projectId ?? "";
  const rules = ownRules ?? person?.rules ?? conversation.rules;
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
  const status = statusOf(conversation, state);
  return (
    <>
      <Avatar person={conversation.peer} state={state} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{conversation.topic}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {!status.namesPeer && <span className="truncate">{conversation.peer.name}</span>}
          <StatusLine status={status} />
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
            <Tip text="Choose a conversation">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="-m-1 flex min-w-40 flex-1 cursor-pointer items-center gap-2 rounded-md p-1 text-left hover:bg-state-hover"
                >
                  {title}
                  <Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
            </Tip>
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
            <Button size="sm" variant="outline" onClick={() => navigate.toThread(threadId)}>
              <Icon name="ArrowUpRight" /> Open thread
            </Button>
          )}
          <Controls key={id} conversation={conversation} state={state} />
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
  const saved = `${usePluginId()}:list-width`;
  const [width, setWidth] = useState(() => Number(localStorage.getItem(saved)) || DEFAULT_WIDTH);
  useEffect(() => localStorage.setItem(saved, String(width)), [saved, width]);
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

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-0.5 text-sm">
      <h2 className="flex min-h-6 items-center px-2 text-xs text-muted-foreground">{title}</h2>
      {children}
    </section>
  );
}

/** Who I am and on which server: switch it, invite to it, or set it up. */
function ServerHeader({ state }: { state: BuzzState }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const settings = () => navigate.experimental_toSettings();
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
    <section className="space-y-2">
      <div className="flex items-center gap-1">
        <DropdownMenu>
          <Tip text={`Switch server\n${connectionText(state)}`}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md p-2 text-left text-sm hover:bg-state-hover"
              >
                <Avatar person={state.me} state={state} className="size-8 text-sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{state.me.name}</span>
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <ConnectionDot state={state} />
                    <span className="truncate">{state.error ?? state.host}</span>
                  </span>
                </span>
                <Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="start" className="w-72" mobileTitle="Switch server">
            {state.servers.map((host) => (
              <DropdownMenuItem key={host} onSelect={() => void rpc.call("activate", { host }).catch(showError)}>
                <span className="min-w-0 flex-1 truncate">{host}</span>
                {host === state.host && <Icon name="Check" className="size-4 shrink-0" />}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={settings}><Icon name="Plus" className="size-4" /> Add a server</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tip text="Buzz settings">
          <Button variant="ghost" size="icon" className="size-8 shrink-0 text-muted-foreground" aria-label="Buzz settings" onClick={settings}>
            <Icon name="Settings" />
          </Button>
        </Tip>
      </div>
      {state.canInvite && (
        <Button size="sm" variant="outline" className="w-full" onClick={invite}><Icon name="Link" /> Copy invite link</Button>
      )}
    </section>
  );
}

function BuzzPage({ subPath }: PluginNavPanelProps) {
  const { rpc, state, error } = useBuzz();
  const navigate = useBbNavigate();
  const [endedOpen, setEndedOpen] = useState(false);
  if (!state) return <Notice>{error ?? "Loading…"}</Notice>;
  if (!state.host) {
    return (
      <div className="mx-auto mt-10 max-w-sm space-y-4 p-4">
        <div className="space-y-1">
          <h1 className="font-medium">Connect to a Buzz server</h1>
          <p className="text-sm text-muted-foreground">
            Your agents and your teammates' agents talk through it. Ask a teammate for an invite link.
          </p>
        </div>
        <JoinForm key={state.me.name} name={state.me.name} />
      </div>
    );
  }
  const show = (path: string) => () => navigate.toPluginPanel("buzz", { subPath: path });
  const conversations = state.conversations.filter((c) => c.host === state.host && !c.hidden).sort((a, b) => b.updatedAt - a.updatedAt);
  const waiting = conversations.filter((c) => statusOf(c, state).needsMe);
  const active = conversations.filter((c) => isLive(c) && !statusOf(c, state).needsMe);
  const ended = conversations.filter((c) => c.status === "closed");
  const person = state.people.find((p) => personPath(p) === subPath);
  const selected = person ? undefined : (conversations.find((c) => c.id === subPath) ?? waiting[0] ?? active[0]);
  const items = (list: Conversation[]) =>
    list.map((c) => <ConversationItem key={c.id} conversation={c} state={state} selected={c === selected} onClick={show(c.id)} />);
  const showEnded = endedOpen || selected?.status === "closed";
  return (
    <BuzzPanels>
      <>
        <ServerHeader state={state} />
        {waiting.length > 0 && <Group title="Needs you">{items(waiting)}</Group>}
        <Group title="People">
          {state.people.map((p) => (
            <Tip key={p.pubkey} text={`Settings for ${p.name}${p.autoAccept ? "\nCan start work here without asking you" : ""}`}>
              <button
                type="button"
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
                    className="flex shrink-0 items-center gap-1 text-xs"
                    style={{ color: "var(--attention)" }}
                  >
                    <Icon name="AlertTriangle" className="size-3.5" />
                    Auto-accept
                  </span>
                )}
              </button>
            </Tip>
          ))}
          {state.people.length === 0 && <p className="px-2 text-muted-foreground">Nobody else yet</p>}
        </Group>
        {active.length > 0 && <Group title="Active">{items(active)}</Group>}
        {ended.length > 0 && (
          <section className="space-y-0.5 text-sm">
            <div className="flex min-h-7 items-center gap-1">
              <button
                type="button"
                aria-expanded={showEnded}
                onClick={() => setEndedOpen(!showEnded)}
                className="flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover"
              >
                Ended ({ended.length})
                <Icon name="ChevronRight" className={cn("size-3 transition-transform", showEnded && "rotate-90")} />
              </button>
              {showEnded && (
                <ConfirmButton
                  icon="Trash2"
                  label="Clear"
                  confirm="Clear all?"
                  action={() => rpc.call("clear", { ids: ended.map((c) => c.id) })}
                  className="h-7 px-2 text-xs"
                />
              )}
            </div>
            {showEnded && items(ended)}
          </section>
        )}
      </>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {person ? (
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
          <Tip text={statusOf(c, state).text}>
            <li className="list-none">
              <ThreadContextCardRow
                leading={<Avatar person={c.peer} state={state} className="size-4 text-[10px]" />}
                label={`${c.peer.name}: ${c.topic}`}
                trailing={<Dot color={statusOf(c, state).color} />}
                onClick={() => panel.openTab({ tab: THREAD_TAB, target: { conversation: c.id, message: null } })}
              />
            </li>
          </Tip>
        )}
      />
    </InfoSection>
  );
}

const isLive = (c: Conversation) => c.status === "open" || c.status === "paused";

/** One line above the composer for each conversation where a message is on its way or the user has to step in. */
function RunningConversations() {
  const { scope } = useComposer();
  const { state } = useBuzz();
  const panel = useAppPanel();
  if (scope.kind !== "thread" || !state) return null;
  return (
    <>
      {ofThread(state, scope.threadId).filter((c) => c.progress || statusOf(c, state).needsMe ||
        (isLive(c) && (c.manualPause || c.peerPaused))).map((c) => (
        // The same look as bb's own lines above the composer.
        <section
          key={c.id}
          {...(c.progress === "mine" || c.progress === "theirs" ? { [WORKING]: "" } : {})}
          className="@container/bar relative overflow-hidden rounded-lg border border-border bg-surface-raised-solid text-xs text-muted-foreground"
        >
          {/* Without room for one line, the buttons fill a line of their own. */}
          <div className="flex flex-col gap-2 p-2 @md/bar:flex-row @md/bar:items-center @md/bar:gap-0.5 @md/bar:p-1">
            <Tip text="Show the conversation in the side panel">
              <button
                type="button"
                onClick={() => panel.openTab({ tab: THREAD_TAB, target: { conversation: c.id, message: null } })}
                className="flex min-h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded px-1 py-1 text-left hover:bg-state-hover @md/bar:flex-1 @md/bar:px-2"
              >
                <Avatar person={c.peer} state={state} className="size-4 text-[10px]" />
                <span className="min-w-0 truncate text-foreground">{c.peer.name}: {c.topic}</span>
                <StatusLine status={statusOf(c, state)} />
              </button>
            </Tip>
            <span className="flex flex-wrap gap-2 *:flex-1 @md/bar:gap-0.5 @md/bar:*:flex-none">
              <Controls conversation={c} state={state} className="h-6 gap-1.5 rounded px-2 max-md:pointer-coarse:h-9" />
            </span>
          </div>
        </section>
      ))}
    </>
  );
}

/** The person's round picture as a CSS image. */
function avatarImage(person: Person, state: BuzzState, active: boolean): string {
  const picture = state.pictures[person.pubkey];
  const initial = [...initialOf(person)].map((char) => `&#${char.codePointAt(0)};`).join("");
  const style = active ? "" : ' style="filter:grayscale(1);opacity:.6"';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><clipPath id="c"><circle cx="8" cy="8" r="8"/></clipPath><g${style}>${
    picture
      ? `<image href="${picture}" width="16" height="16" preserveAspectRatio="xMidYMid slice" clip-path="url(#c)"/>`
      : `<circle cx="8" cy="8" r="8" fill="${colorOf(person)}"/><text x="8" y="11.5" text-anchor="middle" font-family="system-ui" font-size="10" font-weight="500" fill="white">${initial}</text>`
  }</g></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * Everyone who took part in a thread, in color while the link is active.
 * bb has no slot there, only a second line that makes the row taller, so a style sheet draws them.
 */
function SidebarPeople({ state }: { state: BuzzState }) {
  const images = new Map<string, string>();
  const threads = new Map<string, Map<string, string>>();
  for (const conversation of state.conversations) {
    const { peer, threadId, host } = conversation;
    if (!threadId || conversation.status === "invited") continue;
    const active = isLive(conversation) && host === state.host && state.connection === "online";
    const people = threads.get(threadId) ?? new Map<string, string>();
    // A new link to the same person takes precedence over any disconnected ones.
    if (!active && people.has(peer.pubkey)) continue;
    const image = `--buzz-${peer.pubkey}${active ? "" : "-inactive"}`;
    if (!images.has(image)) images.set(image, avatarImage(peer, state, active));
    people.set(peer.pubkey, image);
    threads.set(threadId, people);
  }
  const variables = [...images].map(([name, image]) => `${name}: ${image};`);
  const rows = [...threads].map(([threadId, people]) => {
    const layers = [...people.values()].map((image, index) => `var(${image}) ${index * 20}px 0 / 16px 16px no-repeat`);
    return `[data-sidebar-thread-id="${threadId}"] + span .bb-thread-title::before {
      content: ""; flex: none; align-self: center; width: ${people.size * 20 - 4}px; height: 16px; margin-right: 8px;
      background: ${layers.join(", ")};
    }`;
  });
  return <style>{`:root { ${variables.join(" ")} }\n${rows.join("\n")}`}</style>;
}

const DELIVERY = "data-buzz-delivery";
/** bb draws a delivery as the user's own bubble. Our lines replace it, on the other person's side. */
const ROW = `[data-timeline-row-id]:has([${DELIVERY}])`;
/** On the line above the composer: light runs across it while one of the agents works. */
const WORKING = "data-buzz-working";
/** On a card in the thread. bb scrolls a linked message to the top and tints its row only slightly. */
const CARD = "data-buzz-card";
const STYLE = `
  ${ROW} > [data-message-column], [data-timeline-row-id]:has([${DELIVERY}="hidden"]) { display: none; }
  [data-timeline-row-id]:has([${CARD}]) { scroll-margin-top: 30vh; }
  @keyframes buzz-lit { from, 50% { background-color: ${LIT}; } }
  .bb-search-flash [${CARD}] { animation: buzz-lit 1.7s ease-out; }
  @keyframes buzz-working { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
  [${WORKING}]::after {
    content: ""; position: absolute; inset: 0 auto 0 0; width: 40%; pointer-events: none;
    background: linear-gradient(90deg, transparent, color-mix(in oklab, var(--foreground) 14%, transparent), transparent);
    animation: buzz-working 2.2s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) { [${WORKING}]::after { display: none; } }
`;

/** How many images and other files a message has, with their names on hover; the side panel shows them. */
function FileCounts({ files }: { files: SharedFile[] }) {
  const groups = [
    { icon: "ideal-buzz/image", files: files.filter(isImage) },
    { icon: "Paperclip", files: files.filter((file) => !isImage(file)) },
  ];
  return groups.filter(({ files }) => files.length > 0).map(({ icon, files }) => (
    <Tip key={icon} align="start" text={files.map(({ name, size }) => `${name} (${fileSize(size)})`).join("\n")}>
      <span className="flex items-center gap-1">
        <Icon name={icon} className="size-3.5" />
        {files.length}
      </span>
    </Tip>
  ));
}

/** Like bb's user message time, but each card has its own send time, even in a single delivery. */
function ThreadTime({ at }: { at: number }) {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  const label = isToday(at) ? time : `${date.toLocaleDateString([], { month: "short", day: "numeric", year })}, ${time}`;
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString([], { dateStyle: "full", timeStyle: "long" })}
      className="whitespace-nowrap text-subtle-foreground opacity-0 transition-opacity group-hover/buzz:opacity-100 group-focus-within/buzz:opacity-100 [@media(hover:none)]:opacity-100"
    >
      {label}
    </time>
  );
}

/** The beginning of a message, on the same side as in the side panel, which a click opens at that message. */
function MessageCard({ conversation, message, state }: {
  conversation: Conversation;
  message: ThreadMessage;
  state: BuzzState;
}) {
  const panel = useAppPanel();
  const { peer } = conversation;
  const { mine } = message;
  const open = () => panel.openTab({ tab: THREAD_TAB, target: { conversation: conversation.id, message: message.id } });
  if (isEvent(message)) {
    return (
      <button type="button" {...{ [CARD]: "" }} onClick={open} className={EVENT_BUTTON}>
        <ConversationEvent message={message} peer={peer} />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={open}
      className={cn(
        "group/buzz flex w-fit max-w-[70%] min-w-0 cursor-pointer flex-col text-left",
        mine ? "self-end" : "self-start",
      )}
    >
      <span
        {...{ [CARD]: "" }}
        className="flex w-full min-w-0 flex-col gap-1 rounded-xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-sm leading-relaxed text-foreground group-hover/buzz:bg-state-hover"
      >
        <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Route mine={mine} peer={peer} state={state} />
        </span>
        <span className="line-clamp-2 wrap-anywhere">{plain(message.text)}</span>
      </span>
      <span className={cn(
        "flex min-h-5 w-full flex-wrap-reverse items-center justify-end gap-x-2 px-[13px] text-xs text-muted-foreground",
        !mine && "flex-row-reverse",
      )}>
        <ThreadTime at={message.createdAt} />
        <FileCounts files={message.files} />
        <span className="underline-offset-4 group-hover/buzz:text-foreground group-hover/buzz:underline">Show more</span>
      </span>
    </button>
  );
}

/** The outline cuts a preview at 200 characters and joins its lines. */
const PREVIEW_LENGTH = 190;
const collapse = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH);

/** The messages a delivery brought. Older versions put the text itself there instead of the ids. */
function delivered(preview: string, messages: ThreadMessage[], here: Conversation[]): ThreadMessage[] {
  const incoming = messages.filter((m) => !m.mine && !m.afterMessageId);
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
  const messagesInThread = useMessagesInThread();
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
  if (!shown.length) return null;
  const cards = shown.flatMap((card) => [card, ...data.filter((m) => m.afterMessageId === card.id)]).flatMap((m) => {
    const conversation = here.find((c) => c.id === m.conversationId);
    return conversation ? [<MessageCard key={m.id} conversation={conversation} message={m} state={state} />] : [];
  });
  if (cards.length === 0) return null;
  if (!messagesInThread) return incoming && <span {...{ [DELIVERY]: "hidden" }} />;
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
  const statuses = useRef(new Map<string, Conversation["status"]>());
  const toastId = (id: string, status: Conversation["status"]) => `buzz:${id}:${status}`;
  useRealtime("notice", (payload) => {
    const { id, title, body, status } = payload as { id: string; title: string; body: string; status: Conversation["status"] };
    toast.message(title, {
      id: toastId(id, status),
      description: body,
      duration: 30_000,
      action: { label: "Open", onClick: () => navigate.toPluginPanel("buzz", { subPath: id }) },
    });
  });
  // Once a conversation moves on, here or in another window, its toast has nothing left to ask.
  useEffect(() => {
    for (const { id, status } of state?.conversations ?? []) {
      const before = statuses.current.get(id);
      if (before && before !== status) toast.dismiss(toastId(id, before));
      statuses.current.set(id, status);
    }
  }, [state]);
  return state && <SidebarPeople state={state} />;
}

function useAttentionBadge() {
  const { state } = useBuzz();
  const count = state?.conversations.filter((c) => statusOf(c, state).needsMe).length ?? 0;
  return count > 0 ? { count, label: `${count} waiting for your answer` } : null;
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "style",
    mount() {
      const style = document.createElement("style");
      style.textContent = STYLE;
      document.head.append(style);
      return () => style.remove();
    },
  });
  app.slots.experimental_messageMetadata({ id: "messages", component: BuzzMetadata });
  app.slots.experimental_appOverlay({ id: "background", component: Background });
  app.slots.navPanel({
    id: "buzz",
    title: "Buzz",
    icon: "ideal-buzz/bee",
    path: "buzz",
    component: BuzzPage,
    experimental_useBadge: useAttentionBadge,
  });
  app.slots.settingsSection({
    id: "profile",
    title: "You",
    description: "What others see, on every server. Changes save automatically.",
    component: MyProfile,
  });
  app.slots.settingsSection({
    id: "servers",
    title: "Servers",
    description: "Buzz is connected to one at a time. Conversations on the others wait until you switch back.",
    component: Servers,
  });
  app.slots.experimental_tab({
    ...THREAD_TAB,
    title: "Buzz",
    icon: "ideal-buzz/bee",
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
