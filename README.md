# @jive-sh/skill-sync-service

This Cloudflare Worker serves the [skill-sync dashboard](https://skill-sync.jive.sh/) and tells computers when their
synced skills changed. The skills themselves live in a GitHub repository, which each daemon reads and writes with git
([Track the skills repository](#track-the-skills-repository)).

## Track the skills repository

The deployment names one GitHub repository in `wrangler.jsonc`, with the Jive organization whose key reaches it over SSH:

```jsonc
"vars": { "SKILLS_REPOSITORY": "ozyman42/skills", "SKILLS_REPOSITORY_ORGANIZATION": "ozyman42" }
```

Its top-level folders holding a `SKILL.md` are the synced skills. The service holds no skill file and no list of
skills: it keeps only the latest commit on the repository's default branch, in the D1 table `skills_repository_heads`
(one row per repository), and tells every daemon when it moves.

1. `GET /skills-repository`, with a daemon's session, answers the repository, the organization and the latest commit,
   or `"head": null` before the first report:

   ```json
   { "repository": "ozyman42/skills", "organization": "ozyman42", "head": { "sha": "<commit>", "reportedAt": 1798416000000 } }
   ```

2. The daemons are what see the repository: after each fetch or push, a daemon that saw another commit reports it with
   `PUT /skills-repository/head` and `{ "from": "<the head it read>", "to": "<the head it saw>" }` (`from` is null before
   the first report). The head moves only while it is still `from`, in one statement, so a daemon that read an older head
   never moves it back. The answer is `{ "moved": true|false, "head": … }`, the head as it is after the report.
3. When the head moves, the hub sends every connected daemon `changed`, and each fetches. A commit someone else makes
   (the skill refinement workflow, an edit on GitHub) is found by the next daemon to fetch: every daemon fetches at least
   every five minutes, and the first to see the commit reports it.

No webhook and no credential is involved: git signs in through Jive on each computer, and the service never talks to
GitHub. A report from a signed-in daemon is trusted for the commit it names; a wrong one only makes daemons fetch, since
each reads what it writes from the repository itself. Without the two variables both routes answer 404 and no skill
files sync.

| | Worker requests | D1 | Hub requests |
| --- | --- | --- | --- |
| A report that moves the head | 1 | 1 statement by primary key | 1, to send `changed` |
| A report that does not | 1 | 2 statements by primary key, none changing a row | 0 |
| A read | 1 | 1 statement by primary key | 0 |

Counted from the code and [D1's definitions](https://developers.cloudflare.com/d1/platform/pricing/#definitions), not
measured on Cloudflare; `test/skills-repository.test.ts` fails if any grows. Each also makes the session check every
daemon request makes.

### The retired file routes

Daemons before 0.55.0 synced files through `GET /files`, `GET /content/<hash>` and `PUT /files`, and kept the synced
list with `GET /skills` and `PUT /skills/<name>`. Each of those routes now answers HTTP 410 to any caller, signed in or
not. It reads and writes nothing, and its answer is one line naming the repository:

```json
{ "error": "skill files sync through the GitHub repository ozyman42/skills, not this service: run `skill-sync upgrade`" }
```

A daemon from before 0.55.0 then shows the folder as needing attention, with that line. It keeps every local file and
upgrades itself from npm within five minutes. A 0.55.0 daemon syncs each folder through the service one last time before
it moves the folder to the repository, so a folder that had not moved yet needs a daemon that takes this 410 as a
service holding nothing. Until then the 0.55.0 daemon shows that folder as needing attention on every sync.

Migration `0006_remove_file_sync.sql` dropped these from D1:

- the file index, `files`;
- the synced list, `synced_skills`;
- each folder's file paths and hashes, `skills.files`.

`POST /folders` keeps each folder's skills by name only. It answers each enabled folder with an empty `skills` list,
since which skills sync is for the repository to say. The dashboard lists each folder's skills by name, with no tick and
no file hash.

The R2 bucket `jive-skill-sync-content` is no longer bound to the Worker. Until someone empties and deletes it on the
Cloudflare dashboard (R2, the bucket, Settings), it still holds the bytes of every file that synced through the service,
including the credential `autonomous-skill-refinement/typesafe-api-key`. The deploy cannot delete it: its Cloudflare
token carries only Workers Scripts Write and D1 Write.

## Computers, keys and IDs

A computer is named by its Jive machine key: a P-256 key that jive-daemon keeps in the Secure Enclave, a TPM or an
owner-only file, and signs with for skill-sync. The public half is the computer's permanent identity. The D1 table
`machines` maps each key to the computer's ID, its only name: lowercase letters, digits and single hyphens, unique
across computers, enforced by the table itself. Every other table that stores a computer stores its key, so
renaming a computer on the dashboard changes one row. A rename to an ID another computer has, or to one that breaks
the rule, is refused and the dashboard says why. People only ever see the ID; a computer without one reads "No ID".

A computer's first sign-in must ask for an ID (`skill-sync login --id <id>`); a missing, invalid or taken ID is
refused with the rule. A computer the service already knows keeps its ID: its sign-in sends no ID, and one that
sends `--id` is refused with a message to rename it on the dashboard instead. Signing in proves the key: the daemon's
claim is signed by jive-daemon. The sign-in gives a device token, which only starts sessions: the daemon asks for a
challenge (`POST /cli/session-challenges`), has jive-daemon sign it, and sends the signature
(`POST /cli/sessions`) for a session token. Every other request carries the session token and names the key in the
`x-skill-sync-machine-key` header; the service refuses a session used with another computer's key, and a session
the next one ended. A daemon older than Jive machine keys (skill-sync 0.33 and older) is refused with HTTP 426 and
a message to run `skill-sync upgrade`.

Computers known under an older key keep their data. At its first session, a daemon whose rows are still under a
key from before machine keys moves them to its Jive key on its device token alone; one under the Ed25519 key of
skill-sync 0.32 or 0.33 must also sign with that key. Computers that migration 0002 could only number
(`machine-<n>`) have no ID: they start no session until someone names them, by `skill-sync login --id <id>` or a
dashboard rename.

## Inspect a workflow

Open [Workflows](https://skill-sync.jive.sh/#workflows) and choose a computer and a workflow.
[Skill refinement](https://skill-sync.jive.sh/#refinement) shows the same diagram above the step records.
Drag in any direction to pan. Scroll or pinch to zoom. Select **Recenter** to return to the start at 100% zoom.

Start at the named trigger. Each label along the bottom of a step names an outcome. Follow its line
to the matching queue or end state. Hover over a line or focus a label to highlight the route.
A semicircle marks a crossing where the paths stay separate. At a merge, each incoming path meets
a separate peak. A task takes one of those paths and continues along the single line below.

If the computer reports activity, the diagram opens in **In progress**. Select a waiting or running
count to see the current tasks.

Select **Finished** and choose a time period. Each step, queue and end state shows how many of the tasks
that finished in that period reached it and what percentage of the total they represent. A task that
retries a step counts once there. The upper-right badge shows the count and percentage above the
selected metric. **Average** uses the measurements the computer recorded, including repeated visits.
Older reports without a mean show **Average: Unavailable**. A measured zero appears as zero.

When the workflow has model groups, hover over or tap a model icon to see its connector, priority and
remaining allowance. **Model groups** lists the choices in order. **Step assignments** shows which group
each agent or decision step uses. Both sections are read-only. **Active** identifies the choice for new
tasks, even while you’re inspecting finished tasks.

**0% remaining** means the allowance is exhausted. **Unavailable** means the computer could not supply
a reading. Some connectors don’t support subscription windows. **No eligible model** means no choice can
take a new task. **Active model unknown** means the computer didn’t report its current choice.

## Connect an MCP client

A remote client can inspect workflows and submit events to selected computers over the daemon’s
existing connection. No computer needs an inbound port.

1. Sign in to the dashboard with your passkey and open [MCP clients](https://skill-sync.jive.sh/mcp-clients).
2. Name the client and select the workflows it can use. The page only lists workflows that an online
   daemon advertises. Each ID is `<machine ID>.<workflow>`, for example `panda.pr-watch`. Renaming a
   computer on the dashboard renames its workflow IDs; the client keeps its access to them.
3. Choose **Read only** for discovery and for a shared agent. Reserve **Read and submit directly** for
   trusted automation: it submits any event of the selected workflows, without your approval.
4. Select **Create token**. Store the token in the client’s credential manager. The dashboard shows
   it once. Use Streamable HTTP at `https://skill-sync.jive.sh/mcp` with an `Authorization` header
   consisting of `Bearer`, a space and the token. Keep it out of chat, URLs and logs.
5. Call `workflows_list`, then `workflows_describe` with the exact returned ID as `workflow`.
   Use `workflows_list_tasks` and `workflows_get_task` to inspect work. Clients with submission
   access also get `workflows_submit_event`, which takes `workflow`, `event`, `fields` and a stable
   `requestId`.

The server never reroutes a request to another device. A disconnected machine, duplicate machine
connections or an ambiguous workflow ID prevent delivery. A timeout leaves submission status unknown.
Retry with the same client, request ID and fields. Select **Revoke** on the dashboard to
disable a token. After signing a computer out and in again, issue a new token for its new device credential.

## Invite a Discord bot

On **Skills & computers**, set the **Discord bot** token for an online computer. Once the daemon verifies the bot,
select **Add ‹bot name› to a server** and choose the server in Discord.

The invite requests View Channel, Send Messages, Add Reactions, Read Message History, Create Public Threads,
Send Messages in Threads and Attach Files. For an existing installation, allow Attach Files in the watched
parent channel to enable image replies. Text replies work without it.

The invite also requests two permissions for deleting settled conversations. The bot can read and reply
without either management permission.

For an existing installation, grant both only in watched parent channels where you want this cleanup.

- [Manage Threads](https://docs.discord.com/developers/topics/threads#editing--deleting-threads) lets the bot delete
  any thread in the channel and [view private threads](https://docs.discord.com/developers/topics/threads#permissions).
- [Manage Messages](https://docs.discord.com/developers/resources/message#delete-message) lets the bot delete other
  people’s messages in the channel.

When someone [settles a conversation after Done](https://github.com/jive-sh/skill-sync/blob/9afe3c211a2d68f2ea702e92f556a94791d8fc5f/README.md#comment-watch), the bot posts
“Marked as done. Resolving conversation…” and waits at least five seconds. If the conversation is still settled,
the bot permanently deletes only its own public thread and the channel message that started it. If either permission
is missing at the outset, the bot explains what’s missing once and leaves the conversation open. After granting both,
send a new `clanker COMPLETE` in the thread.

## Connect a Slack bot

On **Skills & computers**, choose an online computer. Under **Slack bot**, enter the bot token (`xoxb-`)
and user token (`xoxp-`) from one workspace in the two masked fields, then select **Set**.
The hub checks both sign-ins and sends the pair only to the selected connection. If the computer
reconnects, enter both tokens again. Setup is unavailable while two connections share a computer name.

The daemon replaces both tokens in a private file and reports the bot name and workspace ID or an error.
The user token reads threads. Only the bot posts replies and reactions.

See [Comment watch](https://github.com/jive-sh/skill-sync/blob/9afe3c211a2d68f2ea702e92f556a94791d8fc5f/README.md#comment-watch) for the Slack app scopes and channel commands.

## Receive comment notifications

The hub sends a post identifier to one signed-in computer. The daemon checks its local watch and reads the post
using its own account. Without a matching route, the daemon continues checking every 30 seconds.

Configure the Worker secret `COMMENT_SOURCES` as a JSON array. Each entry has a unique `id` of letters, digits,
underscores or hyphens, an `organization` and the existing `deviceHash` of the computer to notify, from
`device_tokens.token_hash`. An entry that still has the old `machine` field works; the field is ignored.
A change of sign-in requires a new hash. Use organization credentials provisioned for the server. Keep the
daemon's tokens on its computer. Never put the array in source control, a dashboard message or a log.

Use strings for all fields. Configure one destination per Drive file, Discord channel, GitHub repository,
Slack workspace and channel pair, or Confluence site and page pair.

| `platform` | `tenant` | `resource` | Additional fields |
| --- | --- | --- | --- |
| `discord` | Guild ID | Parent channel ID | `botId`, `botToken` |
| `slack` | Workspace ID | Channel ID | `appId`, signing `secret`, `botToken` |
| `github` | Numeric repository ID | `owner/repository` | Webhook `secret`, read `token` |
| `google-doc` | Organization's Drive account ID | File ID | OAuth `clientId`, `clientSecret`, `refreshToken` with file and comment read access |
| `confluence` | HTTPS site origin without trailing slash | Page ID | Connect installation `issuer`, shared `secret`, REST `authorization` header value |

For webhook deliveries use `https://skill-sync.jive.sh/comments/<id>`. The hub returns HTTP 413 for bodies
larger than 1 MiB. Scheduled checks still run if a notification exceeds this limit. Reconnect the designated
daemon after provisioning to start the hub's recurring checks.

- [Discord Gateway](https://docs.discord.com/developers/events/gateway) uses the same bot identity as the local watch.
  Grant access to the watched channels. The hub requests the guild, guild message and guild reaction intents
  on one connection per organization bot. It does not request Message Content. The daemon reads the message
  directly and still needs access to its text to recognize a written tag without a Discord mention.
- [Slack Events API](https://docs.slack.dev/apis/events-api/) uses one callback per app. Choose one of its route IDs.
  Subscribe to channel and private group messages and to `reaction_added` and `reaction_removed`. Grant the bot
  history access. The signed app, workspace and channel select the destination.
- [GitHub webhooks](https://docs.github.com/en/webhooks/webhook-events-and-payloads) use JSON and the events
  `issue_comment`, `pull_request_review_comment` and `pull_request_review`. Grant read access to issues and pull requests.
- [Google Drive](https://developers.google.com/workspace/drive/api/guides/push) requires an authorized HTTPS callback
  domain. The hub registers and renews file watches and lists changed comments and replies before sending their IDs.
- [Confluence Cloud](https://developer.atlassian.com/cloud/confluence/modules/webhook/) requires an existing Connect
  installation with signed `comment_created` webhooks and permission to read the watched page and comments.
  Use one route ID for the installation. The hub selects the page within the same site and installation.

The hub checks for recent changes every 30 seconds, including while connected. Discord and Slack deliver reaction
notifications. The server also compares recent reaction counts and rotates checks of Confluence replies.
The daemon still checks reactions and older conversations on its regular schedule. Google Docs
uses replies for approvals. Only a currently authorized, unambiguous connection can acknowledge a pending event.

## Sign a comment watch in to Figma

`skill-sync figma-login` on a computer prints one link. The person opens it in any browser, allows access in Figma, and
the page then names the Figma account that computer's comment watch reads and posts as. Figma's app needs its client
secret to give and renew tokens ([Figma's OAuth apps](https://developers.figma.com/docs/rest-api/oauth-apps/)), so the
secret stays in this service and no daemon holds it. The service keeps no code and no token.

1. `GET /figma/sign-in?state=…&code_challenge=…` is the printed link. It sends the browser to Figma with the app's client
   ID, the scopes `current_user:read file_comments:read file_comments:write file_metadata:read`, the daemon's state and
   its PKCE challenge. The state is `<machine key>.<nonce>`.
2. `GET /figma/callback` is where Figma sends the browser back. The hub hands the code to the one daemon connected with
   the key the state names, and waits up to 25 seconds for what the daemon made of it. The page then says either which
   account is signed in, or why nothing was kept and what to run. With no daemon connected for that key, or two, the
   code goes nowhere.
3. `POST /figma/token`, signed in as the daemon, exchanges the code with the PKCE verifier only that daemon holds, or
   renews a refresh token. The service adds the client ID and secret with HTTP Basic, as Figma asks. Figma's status
   and body come back inside an HTTP 200 (`FigmaTokenAnswer` in `@jive-sh/skill-sync`), so a Figma limit or fault is
   never mistaken for this service's.

Register the app once:

1. On [figma.com/developers/apps](https://www.figma.com/developers/apps), create an app named `skill-sync` in the team
   whose files the watch reads, and copy its client ID and client secret. Figma shows the secret only once.
2. Under **OAuth credentials**, add the redirect URL `https://skill-sync.jive.sh/figma/callback`.
3. Under **OAuth scopes**, select `current_user:read`, `file_comments:read`, `file_comments:write` and
   `file_metadata:read`.
4. Publish it as a **private** app. Figma does not review a private app, and it works for members of that team.
5. Set the Worker secrets `FIGMA_CLIENT_ID` and `FIGMA_CLIENT_SECRET` to those two values. Until both are set,
   the link page and `POST /figma/token` say Figma sign-in is not set up.

## Deploy the Worker

A push to `main` runs the shared Jive pipeline. The production job builds the dashboard,
looks up the Jive organization server and requests a five-minute Cloudflare credential
for `jive-skill-sync` using its GitHub Actions identity. Only then can Wrangler apply
the D1 migrations in `migrations/` and deploy the Worker. There is no repository secret fallback.
A brand-new credential is refused by D1 for a few seconds, so the deploy asks D1 for `SELECT 1` every
2 seconds, for up to 60 seconds, before it migrates.

### Release order

Daemons upgrade themselves from npm within five minutes of a publish, so the service must be ready
for a new daemon before that daemon exists:

1. For a diagram update, pin the published `@jive-sh/workflow-platform` release under the
   `workflow-renderer` alias and update `bun.lock`. Keep the patched SQLite dashboard on
   `@jive-sh/workflow-platform` 0.7.0. The audit runs Chrome against the built assets in both tabs.
2. Deploy the service and wait for its pipeline to finish. Before publishing a daemon with new activity
   fields, use a signed-in test computer to check its report through `GET /dashboard/workflows`
   with the `machine` and `workflow` query parameters. Check that the response includes the expected
   readings and that both tabs still show reports from older computers.
3. Publish the `@jive-sh/skill-sync` version that needs the new fields.

When a service change would break the daemons already running, the service accepts both the old and
the new protocol for exactly one release. The release after that removes the old protocol, and the
service then refuses older daemons with HTTP 426 and a message to run `skill-sync upgrade`.

The organization owner connects Cloudflare with **Deployments** selected and enables
**Sensitive scopes → Account API Token Provisioning** on Cloudflare’s consent page.
The repository needs the **deploy** grant for this Worker on that connection. If the
connection is replaced, update its ID in [the deploy hook](ci/deploy.ts) and grant the
repository access on the new connection. Cloudflare scopes the temporary credential
to the account, so it can write other Workers and D1 databases until it expires.
