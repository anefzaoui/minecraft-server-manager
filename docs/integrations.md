# Integrations

[← Back to docs index](README.md)

Each server carries its integrations under the **Settings** group: **Discord**, a public **Status Page**, one-click **Invites**, and the optional **Chatbot** tab (admins only). This page covers Discord; [invites & status page](invites-and-status-page.md) covers those two, and [the chatbot](chatbot.md) has its own page.

## Discord notifications

The panel forwards server events to a Discord channel through a webhook. This needs no bot: the [Discord bot](#discord-bot) further down is for starting and stopping servers from Discord.

### Setup

1. In Discord: **Server Settings → Integrations → Webhooks → New Webhook**. Pick the channel and copy the webhook URL.
2. In the panel, open the server's **Settings → Discord** tab, paste the URL into **Webhook URL**, turn the card **on**, and **Save**. The URL is stored encrypted (in the same at-rest store as your API keys).
3. Use **Send Test** to confirm it works.

![Discord integration](images/integrations-discord.png)

To replace a stored URL, paste a new one and save; leave the field blank to keep the current one. The stored URL is shown masked (the token is hidden).

### What gets sent

Notifications are grouped into toggleable categories. All are on by default.

| Category         | Events                                                    |
| ---------------- | --------------------------------------------------------- |
| **Start / Stop** | Server started, server stopped, server fell asleep        |
| **Crashes**      | Crash, crash loop detected, new crash report              |
| **Backups**      | Backup created, backup restored                           |
| **Updates**      | Update applied, rolled back, failed, or skipped           |
| **Kicks / Bans** | Player kicked, player banned                              |
| **Alerts**       | The things that quietly leave a server broken (see below) |

### The Alerts category

`Alerts` is the "something needs a human" channel, for conditions that used to be visible only in the panel:

| Event                   | Meaning                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `oom`                   | The container was stopped for running out of memory.                                                           |
| `unhealthy`             | The process is up but the `mc-health` probe is failing: a live but dead server.                                |
| `startup-stalled`       | Still starting after ~10 min with no "Done" in the logs (with a diagnosis of what to fix, where one is known). |
| `stop-failed`           | A graceful stop didn't take effect and the container is still running.                                         |
| `schedule-failed`       | A scheduled restart / backup / command failed.                                                                 |
| `quota-exceeded`        | Strict-mode disk quota tripped and the server was stopped.                                                     |
| `offline-after-restart` | The server was up before the panel restarted, isn't now, and won't be auto-started.                            |
| `port-change-failed`    | A port change failed and the server could not be put back on its old port, so it is down.                      |
| `auto-restart-gave-up`  | A crashed server was not restarted because another action kept it busy for too long.                           |
| `wake-failed`           | A sleeping server could not be woken, or joining it cannot wake it (with the reason).                          |
| `wake-paused`           | Joins woke a server several times and nobody played, so joining does not wake it for now.                      |

For a message of your own, for example when a player joins or everyone has left, set up an [automation](schedules.md#automations-when-something-happens). It uses the same webhook.

### How delivery works

A background bridge polls the [event log](activity.md) every 15 seconds and forwards mapped rows. If a webhook POST fails transiently, that row is retried on later polls rather than dropped; after a few failed attempts the row is skipped, and delivery failures are logged at most once per hour per server. After a panel restart the bridge sends the events it had not delivered yet, but never more than two hours back; on its very first run it starts from the newest event.

## Discord bot

The bot lets people you choose start, stop, and restart servers from Discord. It is separate from the
notifications above: use one, the other, or both. It is **off** until an admin turns it on, and even
then nobody can use it until you pick who may.

![The Discord Bot card in Settings](images/settings-discord-bot.png)

| Command    | What it does                                                                         |
| ---------- | ------------------------------------------------------------------------------------ |
| `/status`  | Says whether a server is running, how many people play, and how long it has been up. |
| `/start`   | Starts a server.                                                                     |
| `/stop`    | Stops a server. The world is saved first.                                            |
| `/restart` | Restarts a server. The world is saved first.                                         |

While typing a command, people see only the servers they may use. If two of them have the same name, the
list shows each one's ID as well, and a name typed by hand does nothing until one is picked. The answers are private: only the
person who asked sees them.

### Make the bot

You need to be an admin of the panel, and be allowed to add bots to your Discord server.

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and choose **New Application**. Give it a name; people see it in Discord. Use an app of its own: the panel replaces all commands the app has in your Discord server.
2. On the **Installation** page, set the install link to **None**. On the **Bot** page, turn **Public Bot** off, so nobody else can add your bot to their server.
3. Still on the **Bot** page, leave every switch under **Privileged Gateway Intents** off. The bot doesn't need them, and can't read messages or list members.
4. On the **General Information** page, leave **Interactions Endpoint URL** empty.
5. On the **Bot** page, choose **Reset Token** and copy the token. Discord shows it once.
6. In Discord, turn on **User Settings → Advanced → Developer Mode**. Right-click your server's name and choose **Copy Server ID**.
7. In the panel, open **Settings → Discord Bot**, paste the token and the server ID, turn the bot on, and **Save**.
8. The first time, it says **Not Connected**, because the bot isn't in your server yet. Choose **Invite the Bot**, pick your server in Discord, and confirm. The link asks for no permissions in your server. Then choose **Connect Again**.

It should now say **Connected**. The bot answers in this one Discord server only, never in another one
and never in direct messages.

### Pick who may use it

Open a Minecraft server's **Settings → Discord** tab. The **Discord Bot** card, which only admins see,
has two lists:

- **Role IDs:** everyone with one of these roles in your Discord server may use the commands on this Minecraft server. While the bot is connected, click a role's name to add or remove it. Otherwise, copy the ID in Discord under **Server Settings → Roles** (right-click the role, **Copy Role ID**).
- **People's user IDs:** these people may, whatever their roles. Right-click a person in Discord and choose **Copy User ID**.

A list of a few trusted people, or a role that only they have, is best. If nobody is listed, nobody
may. `@everyone` can't be used. Anyone who can hand out a role you list here can also hand out the
right to stop the server.

The bot's card on the **Settings** page lists every Minecraft server somebody may use from Discord. **Add Server** there opens the lists of another one.

A change counts from the next command on. The roles are checked again for every command, so somebody
who loses the role in Discord can no longer use the bot.

### What gets recorded, and the limits

Every start, stop, and restart is in the Minecraft server's history, with the person's Discord account
name and ID. The commands run the same steps as the buttons in the panel, so two things never run on
one server at the same time. Each person can send 10 commands a minute
(`RATE_LIMIT_OUTSIDE_POWER_PER_MIN`; `0` turns the limit off).

The panel connects out to Discord. It needs no open port, no domain, and no address of its own.

### If it says Not Connected

The reason is next to it. With a wrong token, or a bot that isn't in your server, the panel does not
keep trying: fix it, then choose **Save** or **Connect Again**. When Discord can't be reached, the panel
tries again by itself, with longer and longer waits.

If you remove the bot from your Discord server, the panel can keep saying **Connected** until the next
time it connects, because the bot asks Discord for no news about your server. The commands are gone
right away. **Save** in **Settings → Discord Bot** checks it again.

### If somebody gets the token

The token is stored encrypted, like your API keys, and the panel never shows it again. It is not in the
history, in exports, in blueprints, or in the public API. Treat it like a password all the same.

With the token, somebody can act as your bot in Discord: see the channels and write in the places that
everyone in your server can, change or remove its commands, and receive the commands people send in place of the panel. It does not let them into the
panel, and it can't start or stop a server: the panel only acts on commands that Discord itself
delivers, from people on your lists.

If it may have leaked, choose **Reset Token** in the Developer Portal. The old one stops working at
once. Then paste the new one in the panel and save. To stop using the bot, choose **Remove Token** in
the panel and delete the app in the Developer Portal.
