import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

// Both drivers and transactions satisfy this type, so all query code is written once.
export type Database = PgDatabase<PgQueryResultHKT, Record<string, never>>;
export type DbHandle = { db: Database; driver: "postgres" | "pglite"; close(): Promise<void>; migrate(folder: string, table: string): Promise<void> };

/** Accepts postgres://... or pglite:///absolute/dir or pglite://memory. PGlite serves one process only. */
export async function openDb(url: string, opts: { max?: number } = {}): Promise<DbHandle> {
  if (/^postgres(ql)?:\/\//.test(url)) {
    const [{ default: postgres }, { drizzle }, { migrate }] = await Promise.all([
      import("postgres"), import("drizzle-orm/postgres-js"), import("drizzle-orm/postgres-js/migrator"),
    ]);
    const client = postgres(url, { max: opts.max ?? 10, onnotice: () => {} });
    const db = drizzle(client);
    return {
      db: db as unknown as Database, driver: "postgres",
      close: () => client.end({ timeout: 5 }),
      migrate: (migrationsFolder, migrationsTable) => migrate(db, { migrationsFolder, migrationsTable }),
    };
  }
  if (url.startsWith("pglite://")) {
    const [{ PGlite }, { drizzle }, { migrate }] = await Promise.all([
      import("@electric-sql/pglite"), import("drizzle-orm/pglite"), import("drizzle-orm/pglite/migrator"),
    ]);
    const path = url.slice("pglite://".length);
    const memory = path === "" || path === "memory";
    if (!memory) mkdirSync(dirname(path), { recursive: true });
    const client = await PGlite.create(memory ? undefined : path);
    const db = drizzle(client);
    return {
      db: db as unknown as Database, driver: "pglite",
      close: () => client.close(),
      migrate: (migrationsFolder, migrationsTable) => migrate(db, { migrationsFolder, migrationsTable }),
    };
  }
  throw new Error("DATABASE_URL must start with postgres:// or pglite://");
}

/** Opens the index database and applies its migrations. */
export async function openIndexDb(url: string, opts: { migrate?: boolean } = {}): Promise<DbHandle> {
  const h = await openDb(url);
  if (opts.migrate !== false) await h.migrate(fileURLToPath(new URL("../drizzle", import.meta.url)), "migrations_indexer");
  return h;
}
