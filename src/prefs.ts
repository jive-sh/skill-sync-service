import type { FolderPrefs } from "@jive-sh/skill-sync";
import { Query } from "effect-qb";
import { folders, rows, syncedSkills } from "./database";
import type { Env } from "./env";

/**
 * What a machine should sync: each of its enabled folders, each with every skill in `synced_skills`.
 * Deleted skills are included, so each daemon pulls the deletion and removes its own copy.
 *
 * One query used by both the worker (answering a registration) and the hub (pushing a dashboard change),
 * so the two can never disagree about what a checkbox means.
 */
export async function prefsFor(env: Env, machineKey: string): Promise<FolderPrefs[]> {
  const [enabled, list] = await Promise.all([
    rows(
      env.DB,
      Query.select({ path: folders.path }).pipe(
        Query.from(folders),
        Query.where(Query.and(Query.eq(folders.machine_key, machineKey), Query.eq(folders.enabled, 1))),
        Query.orderBy(folders.path),
      ),
    ),
    rows(env.DB, Query.select({ skill: syncedSkills.skill }).pipe(Query.from(syncedSkills), Query.orderBy(syncedSkills.skill))),
  ]);
  const skills = list.map((row) => row.skill);
  return enabled.map((row) => ({ path: row.path, skills }));
}
