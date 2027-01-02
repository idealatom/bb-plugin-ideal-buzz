import type { BuzzState, Conversation } from "./contract.js";

export type Status = { text: string; color: string; needsMe?: true };
export const QUIET = "var(--muted-foreground)";

export function statusOf(
  c: Pick<Conversation, "host" | "status" | "peer" | "progress">,
  state: Pick<BuzzState, "host" | "connection" | "recentPeers">,
): Status {
  if (c.status === "closed") return { text: "Disconnected", color: QUIET };
  if (c.host !== state.host) return { text: `Waits on ${c.host}`, color: QUIET };
  if (c.status === "invited") return { text: "Answer the invitation", color: "var(--attention)", needsMe: true };
  if (c.status === "paused") return { text: "Waiting for you", color: "var(--attention)", needsMe: true };
  if (c.progress === "mine") return { text: "My agent is working", color: "oklch(70% .15 250)" };
  const theirs = "oklch(70% .15 300)";
  if (c.progress === "theirs") return { text: `${c.peer.name}'s agent is working`, color: theirs };
  if (c.progress === "delivered") return { text: `Delivered to ${c.peer.name}`, color: theirs };
  if (c.progress === "sent") return { text: `Sent to ${c.peer.name}`, color: theirs };
  if (state.connection !== "online") return { text: "Relay disconnected", color: QUIET };
  if (state.recentPeers.includes(c.peer.pubkey)) return { text: "Client active recently", color: "var(--success)" };
  return { text: "Presence unknown", color: QUIET };
}
