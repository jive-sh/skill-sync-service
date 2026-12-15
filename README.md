# @jive-sh/skill-sync-service

This Cloudflare Worker serves the [skill-sync dashboard](https://skill-sync.jive.sh/) and syncs skills across computers.

## Invite a Discord bot

On **Skills & computers**, set the **Discord bot** token for an online computer. Once the daemon verifies the bot,
select **Add ‹bot name› to a server** and choose the server in Discord.

The invite requests View Channel, Send Messages, Add Reactions, Read Message History, Create Public Threads
and Send Messages in Threads. The bot can delete its own thread creation notice (Discord message type 18)
without Manage Messages.
