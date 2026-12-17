import { describe, expect, it } from "vitest";
import type { Viewer } from "@x-tech-laboratories/x-app/server/account_sign_in";

import { refuses_download, started_by } from "../src/server/auth.ts";

// ── Who may call what ────────────────────────────────────────────────────────

const session: Viewer = { via: "session", read_only: false, credential_id: 1 };
const owner_token: Viewer = { via: "token", read_only: false, credential_id: 2 };
const read_token: Viewer = { via: "token", read_only: true, credential_id: 3 };

describe("refuses_download", () => {
  it("lets the owner download, by session or a full token, and refuses a read-only token", () => {
    expect(refuses_download(session)).toBe(false);
    expect(refuses_download(owner_token)).toBe(false);
    expect(refuses_download(read_token)).toBe(true);
  });
});

describe("started_by", () => {
  it("names the owner, their token, a config token by its name, or a run nobody asked for", () => {
    const declared = { ...read_token, credential_id: null, declared: { name: "monitor" } } as unknown as Viewer;

    expect(started_by(session)).toBe("the owner");
    expect(started_by(owner_token)).toBe("the owner (token)");
    expect(started_by(declared)).toBe("monitor (token)");
    expect(started_by(null)).toBe("manual");
  });
});
