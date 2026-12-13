// The types of a route's arguments, read from the JSON Schemas its entry in the route table gives them, so the
// server's handler and the schema that checks each request cannot drift apart. Only the schema words the table uses
// are read: a type or a list of types, an enum, and an array's items.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { ParamSpec } from "@x-tech-laboratories/x-app/api_spec";

import type { nix_api } from "./nix_api.ts";

// ── Values ───────────────────────────────────────────────────────────────────

type Scalar<Name> = Name extends "string" ? string : Name extends "integer" | "number" ? number : Name extends "boolean" ? boolean : Name extends "null" ? null : unknown;

// The value a schema lets through.
export type SchemaValue<Schema> = Schema extends { enum: readonly (infer Value)[] }
  ? Value
  : Schema extends { type: "array"; items: infer Items }
    ? SchemaValue<Items>[]
    : Schema extends { type: readonly (infer Names)[] }
      ? Scalar<Names>
      : Schema extends { type: infer Name }
        ? Scalar<Name>
        : unknown;

// The arguments named by a union of parameters, each optional one left out when not given.
export type ArgumentsOf<Param extends ParamSpec> = {
  [Each in Param as Each extends { optional: true } ? never : Each["name"]]: SchemaValue<Each["schema"]>;
} & {
  [Each in Param as Each extends { optional: true } ? Each["name"] : never]?: SchemaValue<Each["schema"]>;
};

// ── Routes ───────────────────────────────────────────────────────────────────

// The `:name` parts of a route's path.
export type PathNames<Path extends string> = Path extends `${string}:${infer Name}/${infer Rest}`
  ? Name | PathNames<`/${Rest}`>
  : Path extends `${string}:${infer Name}`
    ? Name
    : never;

type Spec = { route: string; params: readonly ParamSpec[] };
type VerbOf<Route extends Spec> = Route["route"] extends `${infer Verb} ${string}` ? Verb : never;
type InPath<Route extends Spec> = PathNames<Route["route"] extends `${string} ${infer Path}` ? Path : never>;
type PathParams<Route extends Spec> = Extract<Route["params"][number], { name: InPath<Route> }>;
type OtherParams<Route extends Spec> = Exclude<Route["params"][number], { name: InPath<Route> }>;

// What Fastify's request carries for a route: its path arguments, and the rest in the query of a GET or the body of
// any other verb, as X-App's `route_openapi_document` and `route_tools` place them.
export interface RouteArguments<Route extends Spec> {
  Params: ArgumentsOf<PathParams<Route>>;
  Querystring: VerbOf<Route> extends "GET" | "DELETE" ? ArgumentsOf<OtherParams<Route>> : Record<string, never>;
  Body: VerbOf<Route> extends "GET" | "DELETE" ? undefined : ArgumentsOf<OtherParams<Route>>;
}

export type NixRoutes = typeof nix_api;
export type NixRouteName = keyof NixRoutes & string;
export type NixRouteArguments<Name extends NixRouteName> = RouteArguments<NixRoutes[Name]>;
