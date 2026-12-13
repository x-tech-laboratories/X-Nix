// Draws a web view to HTML in Node, with what it loads answered from fixtures: a fake server behind the global fetch,
// and a use_resource that runs each view's loader once and hands its answer to the next drawing.
//
// A test file mocks X-App's states module with `fake_use_resource` (vi.mock is hoisted, so it imports this helper inside
// the mock's factory), stubs fetch with `serve`, then draws with `render_loaded`.

import type { Resource } from "@x-tech-laboratories/x-app/web/react/states";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { vi } from "vitest";

// ── Fake server ──────────────────────────────────────────────────────────────

export interface Call {
  url: string;
  method: string;
  body: unknown;
}

// An answer to a path: its JSON, or a function of the call giving it; an Error answers 500 with its message.
export type Answer = unknown;

// Answers every call whose URL, or whose path before the query, is a key; anything else is refused with a 404.
export function serve(answers: Record<string, Answer>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    const call = { url, method: init.method ?? "GET", body };
    calls.push(call);
    const key = url in answers ? url : url.split("?")[0] ?? url;
    if (!(key in answers)) return new Response(JSON.stringify({ error: `No answer for ${url}` }), { status: 404 });
    let answer = answers[key];
    if (typeof answer === "function") answer = (answer as (call: Call) => unknown)(call);
    if (answer instanceof Error) return new Response(JSON.stringify({ error: answer.message }), { status: 500 });
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

// ── Fake resources ───────────────────────────────────────────────────────────

type Settled = { data: unknown } | { error: unknown };

const settled = new Map<string, Settled>();
const pending = new Map<string, Promise<unknown>>();

// The same loader with the same dependencies is the same resource, across the drawings of one render_loaded.
function key_of(work: () => Promise<unknown>, dependencies: unknown[]): string {
  return `${work.toString()}\n${JSON.stringify(dependencies)}`;
}

const reload = async () => {};

// Stands in for X-App's use_resource: loading until its loader has run once, then what it answered or why it failed.
export function fake_use_resource<Data>(work: () => Promise<Data>, dependencies: unknown[]): Resource<Data> {
  const key = key_of(work, dependencies);
  const done = settled.get(key);
  if (done !== undefined) {
    return "data" in done
      ? { data: done.data as Data, error: null, loading: false, status: "loaded", reload }
      : { data: null, error: done.error, loading: false, status: "failed", reload };
  }
  if (!pending.has(key)) pending.set(key, work().then((data) => settled.set(key, { data }), (error: unknown) => settled.set(key, { error })));
  return { data: null, error: null, loading: true, status: "loading", reload };
}

// X-App's table sizes its rows' window from the browser's, which Node lacks; vi.unstubAllGlobals takes it back.
export function lend_window(): void {
  if (typeof window === "undefined") vi.stubGlobal("window", { innerHeight: 800, location: { origin: "https://x-nix.test", hash: "" } });
}

// The element drawn once every resource it (and what it draws once loaded) asks for has loaded.
export async function render_loaded(element: ReactElement): Promise<string> {
  lend_window();
  settled.clear();
  pending.clear();
  for (let pass = 0; pass < 10; pass += 1) {
    const html = renderToStaticMarkup(element);
    if (pending.size === 0) return html;
    const waiting = [...pending.values()];
    pending.clear();
    await Promise.all(waiting);
  }
  throw new Error("The view kept asking for more resources");
}

// The text a person reads in the HTML: tags dropped, entities decoded, spaces collapsed.
export function text_of(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// Each <button> in the HTML by its text, and whether it is disabled.
export function buttons_of(html: string): Record<string, boolean> {
  const found: Record<string, boolean> = {};
  for (const match of html.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)) found[text_of(match[2] ?? "")] = /\sdisabled=""/.test(match[1] ?? "");
  return found;
}
