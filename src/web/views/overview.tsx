// The Overview: the signed-in person's own dashboards of cards, kept with their account so they follow them between
// devices. Each card charts what X-Nix knows, filtered, grouped and measured as they set it up, or is one X-Nix draws
// itself; the first dashboard starts as the fleet by status, the week's jobs, what needs attention and the map.

import { clean_dashboards, type Dashboard } from "@x-tech-laboratories/x-app/dashboard";
import { use_account_pref } from "@x-tech-laboratories/x-app/web/react/account_prefs";
import { Dashboards } from "@x-tech-laboratories/x-app/web/react/dashboard";
import { PageHeading } from "@x-tech-laboratories/x-app/web/react/layout";
import { use_pref } from "@x-tech-laboratories/x-app/web/react/prefs";
import { Failure, Skeleton, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { accounts, api, type Health } from "../api.ts";
import { data_sources } from "../dashboard_sources.ts";
import { default_dashboard } from "../default_dashboard.ts";
import { ready_cards } from "./overview_cards.tsx";
import { error_toast, live } from "./shared.tsx";

// The name the dashboards are kept under with the account, which the server allows by the same name.
export const dashboards_pref = "dashboards";

const no_dashboards: Dashboard[] = [];

// Saved dashboards are well formed when cleaning them changes nothing.
function is_dashboards(value: unknown): value is Dashboard[] {
  return Array.isArray(value) && JSON.stringify(clean_dashboards(value)) === JSON.stringify(value);
}

export function OverviewView() {
  const health = use_resource(() => api<Health>("/api/health"), []);
  const [dashboards, set_dashboards, saved] = use_account_pref<Dashboard[]>(accounts, dashboards_pref, no_dashboards, is_dashboards, { on_save_error: error_toast });
  const [active, set_active] = use_pref<string>("x-nix.overview.dashboard", "");

  return (
    <div className="page">
      <PageHeading title="Overview" subtitle={health.data && <>X-Nix {health.data.version} on {health.data.server_name}, started <Age epoch={health.data.started_epoch} />.</>} />
      {saved.status === "loading" && <Skeleton lines={8} />}
      {saved.status === "failed" && <Failure error={saved.error} retry={() => window.location.reload()} />}
      {saved.status === "loaded" && (
        <Dashboards
          dashboards={dashboards}
          on_change={set_dashboards}
          active={active || null}
          on_select={set_active}
          data_sources={data_sources}
          ready_cards={ready_cards}
          refresh={live}
          new_dashboard={default_dashboard}
        />
      )}
    </div>
  );
}
