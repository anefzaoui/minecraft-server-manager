# Letting Bedrock players join

<!-- description: Let Bedrock players on phones, consoles and Windows join your Java server: the Bedrock port, Geyser, Floodgate and the router. -->

[← Back to docs index](README.md)

Minecraft comes in two editions that don't talk to each other: **Java Edition** on computers, and **Bedrock Edition** on phones, tablets, consoles, and Windows. With [Geyser](https://geysermc.org) on your Java server, Bedrock players can join it too, in the same world as everyone else.

You need three things: a Bedrock port, Geyser, and usually Floodgate.

## 1. Give the server a Bedrock port

- **New server:** tick **Let Bedrock Players Join** in the wizard's **Ports** card. The panel fills in the next free port, starting at 19132, the number Bedrock uses by default.
- **Existing server:** open **Settings → Configuration** and find the **Bedrock Port** card, right after the Game Port. Enter a port or click **Use Next Free Port**, then **Save Bedrock Port**. A running server asks first and then restarts, because ports can only change with a restart. The same card changes the port later, or removes it.

![The Bedrock Port card](images/bedrock-port.png)

The panel opens the port for **TCP and UDP**. Bedrock needs both: it connects over TCP first and plays over UDP. The panel also tells Geyser which port to use each time the server starts, so you don't need to set the port in Geyser's own config file.

Keep the Bedrock port and the game port different. Geyser can't share the Java port.

## 2. Install Geyser

Geyser is a plugin for **Paper** (and Purpur or Spigot), and a mod for **Fabric** and **NeoForge**. Vanilla and Forge servers can't run it.

Get the newest build from [geysermc.org/download](https://geysermc.org/download), upload it on the server's **Plugins** or **Mods** tab, and restart the server. Keep it up to date: Bedrock updates itself on most devices, and an old Geyser turns new game versions away.

Geyser supports one Java version at a time, usually the newest. If your server runs an older version, also install [ViaVersion](https://geysermc.org/wiki/geyser/setup/).

## 3. Install Floodgate, so players don't need a Java account

Without Floodgate, each Bedrock player has to sign in with a Java account they own. With [Floodgate](https://geysermc.org/wiki/floodgate/setup/), their Bedrock account is enough. It comes from the same download page and goes in the same place as Geyser. Restart the server once more after adding it.

Bedrock names get a `.` in front (`.Alex`), so they never clash with a Java name. If your server uses a whitelist, add Bedrock players with Floodgate's own command in the console: `fwhitelist add Alex`.

## 4. Open the port on your router

Players on your own network can join right away. For players on the internet, forward the Bedrock port on your router to this machine, **once for TCP and once for UDP** (many routers offer "Both"). If a firewall runs on the machine, allow the port there for both as well.

## 5. Join

In Bedrock Edition, open **Play → Servers → Add Server**. Bedrock asks for the address and the port in two separate fields. The server's **Overview** tab shows both under **Bedrock players**, and the invite text includes them.

The first time, Bedrock may ask the player whether they trust the server. That is normal for a server without an HTTPS certificate. [Geyser explains how to add one](https://geysermc.org/wiki/geyser/nethernet-https/).

### Players on consoles

Xbox, PlayStation, and Nintendo Switch don't let players type in a server address. [Geyser's page on consoles](https://geysermc.org/wiki/geyser/using-geyser-with-consoles/) lists the ways around it:

- **BedrockConnect:** the player changes the DNS setting of their console and picks your server from a menu.
- **MCXboxBroadcast:** you run a second Xbox account that shows the server as a friend's world. The players only add a friend.
- **A helper app on a phone or computer** in the same home, such as MCCompanion, which makes the server look like a game on the local network.

These tools are made by other people and aren't part of the panel or of Geyser.

## Known limits

- Geyser translates between two different games, so some things look or work differently for Bedrock players. Geyser keeps [a list](https://geysermc.org/wiki/geyser/current-limitations/).
- **Mods that add blocks or items** don't reach Bedrock players. Geyser works best on Paper, or on Fabric and NeoForge with mods that only change the server.
- Voice chat mods such as Simple Voice Chat need a Java mod on the player's side, so Bedrock players can't use them.
- Ports 25565, 25575, and 8100 can't be Bedrock ports, because the server uses those numbers itself.

## It doesn't work

- **"Unable to connect to world", or the server shows as offline.** Check that the port is forwarded for TCP _and_ UDP. A setup that was made for UDP only stops working with current Bedrock versions.
- **It works from outside but not at home, or the other way round.** Geyser tells players which address to use for the game itself. List both your home address and your public address under `advertise-addresses` in the `signaling` section of Geyser's config, then restart.
- **"Outdated client" or "outdated server".** Update Geyser.
- **The server doesn't start and says the port is in use.** Another program or server has that port, on TCP or on UDP. Pick another one in the Bedrock Port card.
- **You need the older network layer as well.** Add `geyserTransport=both` to **JVM system properties (-D)** in the server's settings. The older layer keeps the Bedrock port, and the new one then needs a UDP port of its own: set `webrtc-port` in Geyser's config and add that number as an [extra port](servers.md#extra-ports).

## If your server already had a Bedrock port

Earlier versions of the panel opened that port for UDP only. The server keeps running as it is until it is next rebuilt. From then on the port is open for TCP as well, and Geyser listens on the same number players use. To do it now, click **Rebuild Server** in **Settings → Configuration**, and forward TCP on your router next to UDP. Players keep the address they have.

If another program on this machine already uses that number for TCP, the panel leaves the running server alone and says so instead of rebuilding or updating it. Pick another port in the **Bedrock Port** card, or free the port. When the panel itself runs in a container, it can only see the TCP ports of other containers, not those of programs directly on the machine.

If you had added an extra port for Geyser by hand, set the same number as the Bedrock port. The panel then removes the extra port for you.

## Bedrock players and sleeping servers

With **Sleep When Empty** on, Bedrock players can't wake the server: Geyser runs inside it and sleeps along with it. Somebody on Java Edition has to join first, or you start it in the panel. If most of your players are on Bedrock, leave that setting off. See [Sleeping servers](servers.md#sleeping-servers).
