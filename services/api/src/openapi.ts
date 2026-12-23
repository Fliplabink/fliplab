import { z } from "zod";
import type { Route } from "./routes.js";
import { errorBody, health } from "./schemas.js";

/** OpenAPI 3.1 document built from the schemas that also validate requests and type the responses. */
export function buildOpenApi(routes: readonly Route[], version: string) {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of new Map<string, z.ZodType>([["Error", errorBody], ["Health", health], ...routes.map((r) => [r.responseName, r.response] as [string, z.ZodType])]))
    registry.add(schema, { id });
  const { schemas } = z.toJSONSchema(registry, { uri: (id) => `#/components/schemas/${id}` });
  const components = Object.fromEntries(Object.entries(schemas).map(([id, { $schema: _s, $id: _i, ...rest }]) => [id, rest]));

  const ref = (name: string) => ({ "application/json": { schema: { $ref: `#/components/schemas/${name}` } } });
  const error = (description: string) => ({ description, content: ref("Error") });
  const parameters = (where: "path" | "query", object: z.ZodObject) => {
    const j = z.toJSONSchema(object, { io: "input" }) as { properties?: Record<string, { description?: string; default?: unknown }>; required?: string[] };
    return Object.entries(j.properties ?? {}).map(([name, { description, ...schema }]) => ({
      name, in: where, required: where === "path" || (j.required ?? []).includes(name), ...(description ? { description } : {}), schema,
    }));
  };
  const paths: Record<string, unknown> = {
    "/health": { get: { summary: "Liveness", responses: { 200: { description: "OK", content: ref("Health") } } } },
  };
  for (const r of routes) {
    paths[r.path.replace(/:(\w+)/g, "{$1}")] = {
      get: {
        summary: r.summary, parameters: [...parameters("path", r.params), ...parameters("query", r.query)],
        responses: {
          200: { description: "OK", content: ref(r.responseName) }, 400: error("Invalid parameter"),
          ...(r.path.includes(":") ? { 404: error("Not found") } : {}), 429: error("Too many requests"), 502: error("The chain could not be read"),
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Read API", version, description: "Read-only view of the protocol contracts. Amounts are decimal strings in base units, times are unix seconds, hashes and addresses are lower-case hex." },
    paths, components: { schemas: components },
  };
}
