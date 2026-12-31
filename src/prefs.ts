import type { FolderPrefs } from "@jive-sh/skill-sync";
import { Query } from "effect-qb";
import { folders, rows } from "./database";
import type { Env } from "./env";

/**
 * What a machine should sync: each of its enabled folders. Which skills sync is the skills repository's to say
 * (`skills-repository.ts`), and this service keeps no list of them, so each folder's `skills` is empty.
 *
 * One query used by both the worker (answering a registration) and the hub (pushing a dashboard change),
 * so the two can never disagree about what a checkbox means.
 */
export async function prefsFor(env: Env, machineKey: string): Promise<FolderPrefs[]> {
  const enabled = await rows(
    env.DB,
    Query.select({ path: folders.path }).pipe(
      Query.from(folders),
      Query.where(Query.and(Query.eq(folders.machine_key, machineKey), Query.eq(folders.enabled, 1))),
      Query.orderBy(folders.path),
    ),
  );
  return enabled.map((row) => ({ path: row.path, skills: [] }));
}
