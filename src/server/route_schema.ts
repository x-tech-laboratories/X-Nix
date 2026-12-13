// Serves X-Nix's routes from its route table: each route is registered at the verb and path the table gives, with
// JSON Schemas built from the same arguments MCP and OpenAPI offer, so Fastify checks every path, query and body at
// the edge, before the handler runs, and the handler's request is typed from those schemas.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import type { JsonSchema, ParamSpec, RouteSpec } from "@x-tech-laboratories/x-app/api_spec";

import { nix_api } from "../shared/nix_api.ts";
import type { NixRouteArguments, NixRouteName } from "../shared/route_types.ts";
import { split_once } from "../shared/text.ts";

// ── Schemas ──────────────────────────────────────────────────────────────────

export interface RouteSchema {
  params?: JsonSchema;
  querystring?: JsonSchema;
  body?: JsonSchema;
}

function object_of(params: readonly ParamSpec[]): JsonSchema {
  return {
    type: "object",
    properties: Object.fromEntries(params.map((param) => [param.name, param.schema])),
    required: params.filter((param) => param.optional !== true).map((param) => param.name),
  };
}

// The schemas Fastify checks a route's request against: its path arguments, and the rest in the query of a GET or
// DELETE or the body of any other verb, as X-App's `route_openapi_document` places them. Names the table does not
// list are let through, unread, so a page sending a field more is not refused.
export function route_schema(spec: RouteSpec): RouteSchema {
  const [verb, path] = split_once(spec.route, " ");
  const in_path = new Set([...path.matchAll(/:(\w+)/g)].map((match) => match[1]));
  const path_params = spec.params.filter((param) => in_path.has(param.name));
  const rest = spec.params.filter((param) => !in_path.has(param.name));
  const schema: RouteSchema = {};
  if (path_params.length > 0) schema.params = object_of(path_params);
  if (rest.length > 0) schema[verb === "GET" || verb === "DELETE" ? "querystring" : "body"] = object_of(rest);
  return schema;
}

// The words a refused request answers with, naming the argument and what it must be, such as
// "The body's generation must be integer".
function refusal(error: Error & { validationContext?: string; validation?: { instancePath: string; message?: string; params?: { missingProperty?: string } }[] }): string {
  const first = error.validation?.[0];
  if (first === undefined) return error.message;
  const where = { params: "path's", querystring: "query's", body: "body's" }[error.validationContext ?? ""] ?? "request's";
  const missing = first.params?.missingProperty;
  if (missing !== undefined) return `The ${where} ${missing} is missing`;
  const name = first.instancePath.replace(/^\//, "").replaceAll("/", ".");
  return name === "" ? `The ${where.replace(/'s$/, "")} ${first.message ?? "is not valid"}` : `The ${where} ${name} ${first.message ?? "is not valid"}`;
}

// ── Registering ──────────────────────────────────────────────────────────────

type Handler<Name extends NixRouteName> = (request: FastifyRequest<NixRouteArguments<Name>>, reply: FastifyReply) => unknown;

// Serves one route of the table, answering 400 with what is wrong when its request does not fit the route's schemas.
// A body left out, as a POST with nothing to say sends, is checked as an empty one.
export function serve<Name extends NixRouteName>(app: FastifyInstance, name: Name, handler: Handler<Name>): void {
  const spec: RouteSpec = nix_api[name];
  const [verb, url] = split_once(spec.route, " ");
  const schema = route_schema(spec);
  app.route({
    method: verb as HTTPMethods,
    url,
    schema,
    attachValidation: true,
    preValidation: async (request) => {
      if (schema.body !== undefined) request.body ??= {};
    },
    handler: async (request, reply) => {
      if (request.validationError !== undefined) return reply.code(400).send({ error: refusal(request.validationError) });
      // The schemas just checked the request, so it has the types the route table gives its arguments.
      return handler(request as unknown as FastifyRequest<NixRouteArguments<Name>>, reply);
    },
  });
}
