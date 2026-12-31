import { Option, Schema } from "effect";
import { Query } from "effect-qb";
import { firstRow, rows, skillsRepositoryHeads } from "./database";
import { json } from "./util";

/**
 * The git repository daemons sync skills through, which this service only names and tracks: it holds the latest commit
 * on the repository's default branch, and tells every daemon when it moves. The skill files themselves never pass through
 * this service.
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
export const getSkillsRepository = (input: { readonly repository: string | undefined; readonly organization: string | undefined }): Option.Option<SkillsRepository> =>
  Option.map(
    Option.all({
      repository: Schema.decodeUnknownOption(RepositoryName)(input.repository),
      organization: Schema.decodeUnknownOption(OrganizationName)(input.organization),
    }),
    ({ repository, organization }) => ({ repository, organization }),
  );

/** A full commit id: SHA-1 or SHA-256. */
const CommitSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/));

/** `PUT /skills-repository/head`: the head the daemon last read here (null before any) and the one it saw on the repository. */
const HeadReport = Schema.fromJsonString(Schema.Struct({ from: Schema.NullOr(CommitSha), to: CommitSha }));

/** The latest commit as daemons reported it. */
export interface SkillsRepositoryHead {
  readonly sha: string;
  /** When the head moved to it, in milliseconds. */
  readonly reportedAt: number;
}

/** `GET /skills-repository`: the repository, the organization that reaches it, and its latest commit (null before the first report). */
export interface SkillsRepositoryState extends SkillsRepository {
  readonly head: SkillsRepositoryHead | null;
}

/** `PUT /skills-repository/head`: whether the report moved the head, and the head after it. */
export interface HeadReported {
  readonly moved: boolean;
  readonly head: SkillsRepositoryHead | null;
}

const heads = skillsRepositoryHeads;

/** The latest commit recorded for `repository`, or null before the first report. */
export async function readHead(db: D1Database, repository: SkillsRepository): Promise<SkillsRepositoryHead | null> {
  const row = await firstRow(db, Query.select({ sha: heads.sha, reported_at: heads.reported_at }).pipe(
    Query.from(heads), Query.where(Query.eq(heads.repository, repository.repository))));
  return row === undefined ? null : { sha: row.sha, reportedAt: row.reported_at };
}

/** `GET /skills-repository`. */
export async function getState(db: D1Database, repository: SkillsRepository): Promise<Response> {
  const state: SkillsRepositoryState = { ...repository, head: await readHead(db, repository) };
  return json(state);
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
  if (Option.isNone(maybeReport)) return json({ error: "send {\"from\": <the head last read, or null>, \"to\": <the head seen>}, each a full commit id" }, 400);
  const { from, to } = maybeReport.value;
  const repository = input.repository.repository;
  const moved = from === to ? [] : await rows(input.db, from === null
    ? Query.upsert(heads, { repository, sha: to, reported_at: input.now, reported_by_key: input.machineKey }, ["repository"]).pipe(
      Query.returning({ sha: heads.sha }))
    : Query.update(heads, { sha: to, reported_at: input.now, reported_by_key: input.machineKey }).pipe(
      Query.where(Query.and(Query.eq(heads.repository, repository), Query.eq(heads.sha, from))),
      Query.returning({ sha: heads.sha })));
  if (moved.length > 0) {
    await input.announceChanged();
    const reported: HeadReported = { moved: true, head: { sha: to, reportedAt: input.now } };
    return json(reported);
  }
  const reported: HeadReported = { moved: false, head: await readHead(input.db, input.repository) };
  return json(reported);
}
