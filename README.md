# @jive-sh/skill-sync-service

This Cloudflare Worker serves the [skill-sync dashboard](https://skill-sync.jive.sh/) and syncs skills across computers.

## Invite a Discord bot

On **Skills & computers**, set the **Discord bot** token for an online computer. Once the daemon verifies the bot,
select **Add ‹bot name› to a server** and choose the server in Discord.

The invite requests View Channel, Send Messages, Add Reactions, Read Message History, Create Public Threads,
Send Messages in Threads and Manage Threads. The bot can delete its own thread creation notice (Discord message
type 18) without Manage Messages.

For an existing installation, grant the bot **Manage Threads** only in the parent channels where it should
delete settled threads. [Discord also allows the bot to view private threads](https://docs.discord.com/developers/topics/threads#permissions)
wherever it has this permission. The bot only deletes its own public threads after settlement. If Discord denies
deletion, the bot leaves the thread archived and continues watching.

## Connect a Slack bot

On **Skills & computers**, choose an online computer. Under **Slack bot**, enter the bot token (`xoxb-`)
and user token (`xoxp-`) from one workspace in the two masked fields, then select **Set**.
The hub checks both sign-ins and sends the pair only to the selected connection. If the computer
reconnects, enter both tokens again. Setup is unavailable while two connections share a computer name.

The daemon replaces both tokens in a private file and reports the bot name and workspace ID or an error.
The user token reads threads. Only the bot posts replies and reactions.

See [Comment watch](https://github.com/jive-sh/skill-sync#comment-watch) for the Slack app scopes and channel commands.
