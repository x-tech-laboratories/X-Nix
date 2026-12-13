// The actions and choices X-Nix's calls take, which its server, its route table and its page all name.

export type HostActionId = "collect" | "reboot" | "wake";
export const host_action_ids: HostActionId[] = ["collect", "reboot", "wake"];

export type CacheActionId = "build" | "push";
export const cache_action_ids: CacheActionId[] = ["build", "push"];

export type FleetActionId = "build" | "switch" | "reboot";
export const fleet_action_ids: FleetActionId[] = ["build", "switch", "reboot"];

export type MediaFormat = "iso" | "netboot" | "kexec";
export const media_formats: MediaFormat[] = ["iso", "netboot", "kexec"];
export const media_format_labels: Record<MediaFormat, string> = { iso: "Installer ISO", netboot: "Netboot (iPXE)", kexec: "Kexec tarball" };

export type ActionId = "build" | "switch" | "reboot" | "boot" | "test" | "dry-activate";
export const action_ids: ActionId[] = ["build", "switch", "reboot", "boot", "test", "dry-activate"];

export const metric_names = ["store_used_percent", "store_used_bytes", "store_paths", "collection_freed_bytes", "cache_size_bytes"] as const;
