/**
 * Applies app/db/migrations/*.sql to the attestation-log database, in file
 * name order, each once. Applied files are recorded with their sha256 in
 * schema_migrations; a recorded file whose contents changed is an error, so a
 * migration is never silently re-run or skipped after an edit.
 *
 *   DATABASE_URL=postgres://... pnpm --filter @midpoint/scripts migrate
 *
 * The URL is read from the environment only, never from an argument, so it
 * does not land in shell history or process listings. It is never printed.
 *
 * Concurrent runs (two instances starting at once, a build and a start) are
 * serialised by a session advisory lock: the second waits, then finds every
 * migration applied. The lock needs a session, so point DATABASE_URL at the
 * database itself, not a transaction-mode pooler.
 *
 * TLS follows the app's rule (app/src/server/pg-options.ts): required for any
 * public host unless the URL sets sslmode; a private host (Render's internal
 * name, localhost, RFC 1918) connects without it.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import postgres from "postgres";

import { migrationOptions } from "../../app/src/server/pg-options";
import { main } from "./lib";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "../../app/db/migrations");
/** Advisory lock key for migration runs (an arbitrary constant: "midpoint" in ASCII). */
const MIGRATION_LOCK = 0x6d6964706f696e74n.toString();

main(async () => {
  const url = process.env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) throw new Error("set DATABASE_URL to a postgres:// connection string");

  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  if (files.length === 0) throw new Error(`no migrations in ${MIGRATIONS}`);

  // One connection: the advisory lock belongs to it, and every statement below runs on it.
  // TLS as the app chooses it: required for a public host unless the URL sets sslmode.
  const sql = postgres(url, migrationOptions(url));
  try {
    await sql`set lock_timeout = '120s'`;
    await sql`select pg_advisory_lock(${MIGRATION_LOCK}::bigint)`;
    await sql`set lock_timeout = 0`;
    await sql`create table if not exists schema_migrations (
      name text primary key,
      sha256 text not null,
      applied_at timestamptz not null default now()
    )`;
    const applied = new Map(
      (await sql<{ name: string; sha256: string }[]>`select name, sha256 from schema_migrations`).map((r) => [r.name, r.sha256]),
    );

    for (const name of files) {
      const text = readFileSync(join(MIGRATIONS, name), "utf8");
      const sha = createHash("sha256").update(text).digest("hex");
      const prior = applied.get(name);
      if (prior === sha) {
        console.log(`ok       ${name} (already applied)`);
        continue;
      }
      if (prior) throw new Error(`${name} changed after it was applied; add a new migration instead`);
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx`insert into schema_migrations (name, sha256) values (${name}, ${sha})`;
      });
      console.log(`applied  ${name}`);
    }
  } finally {
    // Ending the session releases the lock too; unlock first so a waiter starts at once.
    await sql`select pg_advisory_unlock(${MIGRATION_LOCK}::bigint)`.catch(() => {});
    await sql.end({ timeout: 5 });
  }
});
