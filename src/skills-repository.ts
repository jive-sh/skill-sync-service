import { Option, Schema } from "effect";
import { Query } from "effect-qb";
import { firstRow, rows, skillsRepositoryHeads } from "./database";
import { json } from "./util";

/**
 * The git repository daemons sync skills through, which this service only names and tracks: it holds the latest commit
 * on the repository's default branch, and tells every daemon when it moves. The skill files themselves never pass through
 * this service, and the routes they once did answer 410 (`retiredFileRoute`).
 *
 * The daemons are what see the repository: each one reports the head it fetched or pushed. A report names the commit the
 * daemon last read here (`from`) and the one it saw (`to`); the head moves only while it is still `from`, so a daemon that
 * read the head before another one moved it can never move it back. When it moves, the hub sends every connected daemon
 * `changed`, and each fetches.
 */

/** The repository the deployment names (`SKILLS_REPOSITORY`) and the Jive organization whose key reaches it over SSH. */
export interface SkillsRepository {
  /** `<owner>/<name>` on GitHub. */
  readonly repository: string;
  /** The Jive organization whose key git signs in with (`jive org <organization> ssh`). */
  readonly organization: string;
}

const RepositoryName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/));
const OrganizationName = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));

/** The repository the Worker variables `SKILLS_REPOSITORY` and `SKILLS_REPOSITORY_ORGANIZATION` name; none unless both are set and valid. */
export const getSkillsRepository = (input: {
  readonly maybeRepository: Option.Option<string>;
  readonly maybeOrganization: Option.Option<string>;
}): Option.Option<SkillsRepository> =>
  Option.map(
    Option.all({
      repository: Option.flatMap(input.maybeRepository, Schema.decodeUnknownOption(RepositoryName)),
      organization: Option.flatMap(input.maybeOrganization, Schema.decodeUnknownOption(OrganizationName)),
    }),
    ({ repository, organization }) => ({ repository, organization }),
  );

/**
 * The routes daemons before 0.55.0 synced skill files through, and every daemon's last sync of a folder before it moved
 * to the repository: `GET /files`, `GET /content/<hash>`, `PUT /files`, `GET /skills` and `PUT /skills/<name>`. The
 * service holds no skill file any more, so each answers `retiredFileRoute`, whatever the method.
 */
export const isRetiredFileRoute = (path: string): boolean =>
  path === "/files" || path === "/skills" || path.startsWith("/skills/") || path.startsWith("/content/");

/**
 * The answer to a retired file route: 410, with one line saying where skill files sync now. A daemon shows the line as the
 * reason its sync failed, and deletes nothing for it. It reads and writes nothing.
 */
export function retiredFileRoute(maybeRepository: Option.Option<SkillsRepository>): Response {
  if (Option.isNone(maybeRepository)) return json({ error: "this service no longer syncs skill files: run `skill-sync upgrade`" }, 410);
  return json(
    { error: `skill files sync through the GitHub repository ${maybeRepository.value.repository}, not this service: run \`skill-sync upgrade\`` },
    410,
  );
}

/** A full commit id: SHA-1 or SHA-256. */
const CommitSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/));

/** `PUT /skills-repository/head`: the head the daemon last read here (null before any) and the one it saw on the repository. */
const HeadReport = Schema.fromJsonString(Schema.Struct({ from: Schema.OptionFromNullOr(CommitSha), to: CommitSha }));

const SkillsRepositoryHeadSchema = Schema.Struct({
  sha: Schema.String,
  reportedAt: Schema.Finite,
});

/** The latest commit as daemons reported it. */
export type SkillsRepositoryHead = typeof SkillsRepositoryHeadSchema.Type;

/** `GET /skills-repository`: the repository, the organization that reaches it, and its latest commit (null before the first report). */
export const SkillsRepositoryStateSchema = Schema.Struct({
  repository: Schema.String,
  organization: Schema.String,
  head: Schema.OptionFromNullOr(SkillsRepositoryHeadSchema),
});
export type SkillsRepositoryState = typeof SkillsRepositoryStateSchema.Type;
const encodeSkillsRepositoryState = Schema.encodeSync(SkillsRepositoryStateSchema);

/** `PUT /skills-repository/head`: whether the report moved the head, and the head after it. */
export const HeadReportedSchema = Schema.Struct({
  moved: Schema.Boolean,
  head: Schema.OptionFromNullOr(SkillsRepositoryHeadSchema),
});
export type HeadReported = typeof HeadReportedSchema.Type;
const encodeHeadReported = Schema.encodeSync(HeadReportedSchema);

const heads = skillsRepositoryHeads;

/** The latest commit recorded for `repository`, or none before the first report. */
export async function readHead(db: D1Database, repository: SkillsRepository): Promise<Option.Option<SkillsRepositoryHead>> {
  const maybeRow = await firstRow(
    db,
    Query.select({ sha: heads.sha, reported_at: heads.reported_at }).pipe(Query.from(heads), Query.where(Query.eq(heads.repository, repository.repository))),
  );
  return Option.map(maybeRow, (row) => ({ sha: row.sha, reportedAt: row.reported_at }));
}

/** `GET /skills-repository`. */
export async function getState(db: D1Database, repository: SkillsRepository): Promise<Response> {
  const maybeHead = await readHead(db, repository);
  return json(encodeSkillsRepositoryState({ ...repository, head: maybeHead }));
}

/**
 * `PUT /skills-repository/head` from the machine `machineKey`: moves the head to `to` only while it is still `from` (no
 * head yet when `from` is null), in one statement, and then has `announceChanged` tell every daemon. A report that does
 * not move the head (the head moved since the daemon read it, or already is `to`) changes nothing and is answered with the
 * head as it is.
 */
export async function reportHead(input: {
  readonly request: Request;
  readonly db: D1Database;
  readonly repository: SkillsRepository;
  readonly machineKey: string;
  readonly now: number;
  readonly announceChanged: () => Promise<void>;
}): Promise<Response> {
  const maybeReport = Schema.decodeUnknownOption(HeadReport)(await input.request.text());
  if (Option.isNone(maybeReport)) {
    return json({ error: 'send {"from": <the head last read, or null>, "to": <the head seen>}, each a full commit id' }, 400);
  }
  const { from: maybeFrom, to } = maybeReport.value;
  const repository = input.repository.repository;
  const moved = Option.contains(maybeFrom, to)
    ? []
    : await rows(
        input.db,
        Option.match(maybeFrom, {
          onNone: () =>
            Query.upsert(heads, { repository, sha: to, reported_at: input.now, reported_by_key: input.machineKey }, ["repository"]).pipe(
              Query.returning({ sha: heads.sha }),
            ),
          onSome: (from) =>
            Query.update(heads, { sha: to, reported_at: input.now, reported_by_key: input.machineKey }).pipe(
              Query.where(Query.and(Query.eq(heads.repository, repository), Query.eq(heads.sha, from))),
              Query.returning({ sha: heads.sha }),
            ),
        }),
      );
  if (moved.length > 0) {
    await input.announceChanged();
    return json(encodeHeadReported({ moved: true, head: Option.some({ sha: to, reportedAt: input.now }) }));
  }
  return json(encodeHeadReported({ moved: false, head: await readHead(input.db, input.repository) }));
}
