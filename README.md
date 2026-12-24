# @jive-sh/skill-sync-service

This Cloudflare Worker serves the [skill-sync dashboard](https://skill-sync.jive.sh/) and syncs skills across computers.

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
Drag in any direction to pan. Scroll or pinch to zoom. Select the zoom percentage to return to the start.

Hover over an arrow to trace its path. A small semicircle on a vertical line marks a crossing where
the paths stay separate. A decision has one point at the top and one arrow from the bottom for each
answer. At a merge, each incoming arrow meets a separate peak and a single arrow leads to the next
step or end state. A task takes one path through the merge.

If the computer reports activity, the diagram opens in **In progress**. Select a waiting or running
count to see the current tasks.

Select **Finished** and choose a time period. Each step, queue and end state shows how many of the tasks
that finished in that period reached it and what percentage of the total they represent. A task that
retries a step counts once there. Choose a metric and statistic to see the result on each step’s
lower-right corner. **Unavailable** means the computer didn’t report enough history.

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

1. Deploy the service first, and wait for its pipeline to finish.
2. Then publish the `@jive-sh/skill-sync` version that needs it.

When a service change would break the daemons already running, the service accepts both the old and
the new protocol for exactly one release. The release after that removes the old protocol, and the
service then refuses older daemons with HTTP 426 and a message to run `skill-sync upgrade`.

The organization owner connects Cloudflare with **Deployments** selected and enables
**Sensitive scopes → Account API Token Provisioning** on Cloudflare’s consent page.
The repository needs the **deploy** grant for this Worker on that connection. If the
connection is replaced, update its ID in [the deploy hook](ci/deploy.ts) and grant the
repository access on the new connection. Cloudflare scopes the temporary credential
to the account, so it can write other Workers and D1 databases until it expires.
