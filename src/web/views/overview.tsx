// The Overview's heading: which X-Nix this is and since when, for an address under the Overview; its own address shows
// the person's dashboards instead, which the base app draws from the data and cards `pages.tsx` declares.

import { PageHeading } from "@x-tech-laboratories/x-app/web/react/layout";
import { use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { api, type Health } from "../api.ts";

export function OverviewView() {
  const health = use_resource(() => api<Health>("/api/health"), []);
  return (
    <div className="page">
      <PageHeading title="Overview" subtitle={health.data && <>X-Nix {health.data.version} on {health.data.server_name}, started <Age epoch={health.data.started_epoch} />.</>} />
    </div>
  );
}
