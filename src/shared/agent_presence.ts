// Whether a host's agent reads as connected, reconnecting, asleep or offline. An agent that has just gone away keeps
// redialling with a backoff of up to a minute, so it reads as reconnecting until it has missed a few attempts; a host
// that is woken on demand reads as asleep, since being away is how it normally sits, until a wake of it fails.

// ── Presence ─────────────────────────────────────────────────────────────────

export type AgentPresence = "server" | "connected" | "reconnecting" | "asleep" | "offline";

// How long after an agent went away it still reads as reconnecting: a few of its redials at the longest backoff.
export const reconnect_grace_in_seconds = 180;

export interface PresenceFacts {
  // Whether the host is the server's own, which needs no agent.
  own: boolean;
  connected: boolean;
  // Since when the agent has not been connected, or null when that is not known.
  gone_epoch: number | null;
  // Whether wake-on-LAN is set up for the host.
  wakes: boolean;
  // Whether the host's last wake failed, with no agent dialling in since.
  wake_failed?: boolean;
}

export function agent_presence(facts: PresenceFacts, now: number): AgentPresence {
  if (facts.own) return "server";
  if (facts.connected) return "connected";
  if (facts.gone_epoch !== null && now - facts.gone_epoch < reconnect_grace_in_seconds) return "reconnecting";
  return facts.wakes && facts.wake_failed !== true ? "asleep" : "offline";
}
