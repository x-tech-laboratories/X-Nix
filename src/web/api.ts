// Calls the server's JSON API and names the shapes it answers with, which the server declares in src/shared.

import { create_api } from "@x-tech-laboratories/x-app/web/api";
import { data_watch } from "@x-tech-laboratories/x-app/app/web/page";
import { LoginNeeded } from "@x-tech-laboratories/x-app/web/states";

import type { FleetActionId } from "../shared/action_ids.ts";
import type { BuildProgress as KeptProgress, FleetOutcome as KeptFleetOutcome, FleetRun as KeptFleetRun, FleetView } from "../shared/api_types.ts";

// The session has lapsed or never began, so the page asks for the password.
export { LoginNeeded };

// ── Answers ──────────────────────────────────────────────────────────────────

export type { ActionId, CacheActionId, FleetActionId, HostActionId, MediaFormat } from "../shared/action_ids.ts";
export type { Boot, BootEntry, BuildProduct, Generation, Profile } from "../shared/facts.ts";
export type {
  ActionOutcome, ActionView, AgentEntry, BuildAllOutcome, BuildRecord, BuildsAnswer, CacheReading, CacheServerReading, CacheStorage, ClosureDiff, ClosurePath,
  ClosureTree, Collection, DiffOutcome, EventLevel, EventRow, Evaluation, FleetFreeze, GithubAppView as GithubApp, FleetHost, FleetHostState, FleetRunState, FlakeReading, GenerationSize,
  HostReading, InstallRecord, InstallView, Job, JobFor, JobKind, JobLink, JobState, LockedInput, MediaView, Message, Metric, PackageChange, ProvisionedAgentView as ProvisionedAgent,
  HeadWatchView as HeadWatch, InputHeadView as InputHead, Reading, Sample, Status, StoreReading, TargetRow, UpdateOutcome,
  AgentRunView as AgentRun, CacheView as Cache, DeploymentView as Deployment, FlakeView as Flake, HealthAnswer as Health, HostView as Host,
  JobWithOutputFrom as JobWithOutput, ProvisioningView as Provisioning, FlakeRevision, FlakeRevisionView, FlakeRollout, RevisionRollout, RolloutStage, RolloutStageState, RevisionSource, DeploymentEvaluations, RevisionEvaluationView, DeploymentTarget, SystemBuild, CacheEntry, CacheEntryView,
  HostDeploymentView, HostPlaceView, ListedJob, SwitchAttemptsView,
} from "../shared/api_types.ts";

// A build's live progress as a job keeps it; what nix plans is absent from builds read before X-Nix kept it.
export type BuildProgress = Omit<KeptProgress, "planned"> & Partial<Pick<KeptProgress, "planned">>;

// A fleet run, which may be an update when kept in the history from before updates left the fleet.
export type FleetRun = Omit<KeptFleetRun, "action"> & { action: FleetActionId | "update" };
export type Fleet = Omit<FleetView, "runs"> & { runs: FleetRun[] };
export type FleetOutcome = Omit<KeptFleetOutcome, "run"> & { run: FleetRun | null };

// ── Requests ─────────────────────────────────────────────────────────────────

export const api = create_api({ open_paths: ["/api/login"] });

// Bumped whenever the server says something changed, so every open view loads again; the base page follows the feed.
export const changes = data_watch;
