import { Function, Query } from "effect-qb";
import { deviceTokens, machines, machineSessions, sqlOf } from "../src/database";

/**
 * Every computer the service knows, as the deploy log shows it after a deploy: its ID, which kind of key it last proved,
 * when it was last seen and when it last started a session. The key's kind says which protocol its daemon speaks: a
 * Jive machine key (`B…`, skill-sync 0.34 and later), the Ed25519 key of 0.32 and 0.33, or a `legacy:` name from before
 * keys, for a computer that has not signed in since. The service stores no version for a computer that is offline.
 */
export const COMPUTERS_SQL = sqlOf(Query.select({
  id: machines.id, key: machines.key, needs_id: machines.needs_id,
  last_seen: Function.max(deviceTokens.last_seen), last_session: Function.max(machineSessions.created_at),
}).pipe(
  Query.from(machines),
  Query.leftJoin(deviceTokens, Query.eq(deviceTokens.machine_key, machines.key)),
  Query.leftJoin(machineSessions, Query.eq(machineSessions.token_hash, deviceTokens.token_hash)),
  Query.groupBy(machines.key), Query.groupBy(machines.id), Query.groupBy(machines.needs_id), Query.orderBy(machines.id),
));

export interface ComputerRow {
  readonly id: string;
  readonly key: string;
  readonly needs_id: number;
  readonly last_seen: number | null;
  readonly last_session: number | null;
}

const keyKind = (key: string): string =>
  key.startsWith("legacy:") ? "no key yet (skill-sync 0.31 or older, or not signed in since)"
    : key.startsWith("B") && key.length === 87 ? "Jive machine key (skill-sync 0.34 or later)"
      : "Ed25519 key (skill-sync 0.32 or 0.33)";

const when = (ms: number | null): string => (ms === null ? "never" : new Date(ms).toISOString());

/** One line per computer, without its key: what the deploy log prints. */
export const describeComputers = (rows: ReadonlyArray<ComputerRow>): string[] =>
  rows.map((row) => `${row.needs_id === 1 ? "No ID" : row.id}: ${keyKind(row.key)}; last seen ${when(row.last_seen)}; last session ${when(row.last_session)}`);
