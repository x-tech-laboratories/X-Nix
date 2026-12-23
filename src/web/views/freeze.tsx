// The fleet's freeze: a banner over every page while the owner has frozen the fleet, and the button on the Hosts page that
// freezes it with a reason or thaws it.

import { Dialog, open_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { useState } from "react";
import { api, type Fleet, type FleetFreeze } from "../api.ts";
import { live, plain_toast, run_action, useBusy } from "./shared.tsx";

const freeze_path = "/api/fleet/freeze";

async function set_freeze(frozen: boolean, reason = "", done?: () => unknown): Promise<void> {
  await run_action<{ message: string }>(freeze_path, {
    body: { frozen, reason },
    done,
    tell: () => plain_toast({ message: frozen ? "Fleet frozen" : "Fleet thawed" }),
  });
}

// What a frozen fleet holds, in the banner's words.
export function FreezeNotice({ freeze }: { freeze: FleetFreeze }) {
  return (
    <div className="banner tone-fill-warn" role="note">
      <strong>The fleet is frozen</strong> by {freeze.by} since <Age epoch={freeze.since_epoch} />{freeze.reason ? <>: {freeze.reason}</> : null}. No automatic
      switch, scheduled Build, Build all or flake update starts until the owner thaws it; people and fleet runs still can.
    </div>
  );
}

// The banner over every page, shown only while the fleet is frozen.
export function FrozenBanner() {
  const fleet = use_resource(() => api<Fleet>("/api/fleet"), [], live);
  const freeze = fleet.data?.freeze ?? null;
  return freeze === null ? null : <FreezeNotice freeze={freeze} />;
}

function FreezeDialog({ close, done }: { close: () => void; done?: () => unknown }) {
  const [reason, set_reason] = useState("");
  const [, guard] = useBusy();
  return (
    <Dialog
      title="Freeze the fleet"
      subtitle="Holds every automatic switch, scheduled Build, Build all and flake update until the fleet is thawed."
      on_close={close}
      form={{ submit_label: "Freeze", danger: true, on_submit: (event) => {
        event.preventDefault();
        void guard(() => set_freeze(true, reason, done)).then(close);
      } }}
    >
      <label className="field">
        <span className="field-label">Reason</span>
        <input type="text" maxLength={200} value={reason} placeholder="Such as: release week" onChange={(event) => set_reason(event.currentTarget.value)} />
      </label>
    </Dialog>
  );
}

// Freezes the fleet with a reason, or thaws a frozen one.
// Calls done once the fleet's freeze has changed, so the page shows it at once.
export function FreezeButton({ freeze, done }: { freeze: FleetFreeze | null; done?: () => unknown }) {
  const [thawing, guard] = useBusy();
  if (freeze !== null) return <button type="button" disabled={thawing} onClick={() => void guard(() => set_freeze(false, "", done))}>Thaw the fleet</button>;
  return <button type="button" className="danger" onClick={() => open_dialog((close) => <FreezeDialog close={close} done={done} />)}>Freeze the fleet</button>;
}
