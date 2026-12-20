# @jive-sh/skill-sync-service

This Cloudflare Worker serves the [skill-sync dashboard](https://skill-sync.jive.sh/) and syncs skills across computers.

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
underscores or hyphens, an `organization`, a `machine` name and its existing `deviceHash` from
`device_tokens.token_hash`. Use the registered machine ID, which can differ from its display name.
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
