# Live map

<!-- description: Turn on a BlueMap live 3D map of a server's world in one click, served only through the panel's sign-in. -->

[← Back to docs index](README.md)

A server's **World → Map** tab shows a live, zoomable 3D map of its world, drawn by [BlueMap](https://bluemap.bluecolored.de/) (free and open source), with player positions and every dimension. The panel installs it, configures it and serves it; you never open a port or edit a config file for it.

## Turning it on

1. Open the server, then **World → Map**.
2. Press **Enable Live Map**. The panel installs the BlueMap build that matches the server's loader and Minecraft version from Modrinth, accepts BlueMap's resource download for you, and picks a free port for it.
3. Restart the server (the change applies on the next start, and the server is marked as waiting for one).

BlueMap renders in the background, so a new map takes a few minutes to draw its first tiles. Until then the tab says the map isn't up yet and checks again by itself. Once it is up, **Fullscreen** opens the map in its own browser tab.

It works on servers with a mod loader (Fabric, Quilt, Forge, NeoForge) and on plugin servers (Paper, Purpur and the rest of the Paper family, Spigot), including modpack servers. Vanilla servers have no BlueMap build, and the tab says so.

## Who can see it

The map is served only through the panel, behind its sign-in: anyone who can view the server in the panel can open its map, and nobody else. BlueMap's own port is never meant to be opened to the internet ([ports at a glance](https://github.com/anefzaoui/minecraft-server-manager#ports-at-a-glance)). Turning the map on or off needs the server's **Settings** permission ([users & roles](users-and-roles.md#per-server-permissions)).

When the panel itself runs in Docker it reaches BlueMap inside the server's container; the [README](https://github.com/anefzaoui/minecraft-server-manager#installation) explains the details for reverse-proxy setups.

## Turning it off

**Disable Map** removes the BlueMap jar the panel installed and frees its port, again from the next restart. The world itself is untouched; rendered map tiles stay in the server's folder until you delete them on the **Files** tab.

Related: [worlds & files](worlds-and-files.md), [invites & status page](invites-and-status-page.md).

## Sharing the map with a public link

By default only people who sign in to the panel see the map. To show it to your players, open **World → Map** and use the **Public Map Link** card under the map:

1. Turn the switch on and pick an address, for example `my-server`.
2. Press **Save**. The map is now at `https://your-panel/live-map/my-server/`, and **Copy Link** copies the full address.

![The Public Map Link card](images/public-map.png)

Anyone who has the link can open it, without an account. Think about what that shows before you turn it on: **the map shows where players are, live, with their names**, and everything they have built. BlueMap's own settings can hide players or parts of the world if you want to share the map without them.

What the link does and doesn't do:

- It is off until you turn it on, and each server has its own. Turning it on or off needs the server's **Settings** permission.
- It goes through the panel, so no extra port is opened. It reaches the map's own files and nothing else of the panel, and it sets no cookie.
- Turning it off works at once, also for people who have the map open: they see the map they already loaded, and nothing new. An address that is off gives the same answer as one that never existed.
- Disabling the live map turns the public link off too. It stays off if you enable the map again later.
- While the server is stopped, the link says that the map isn't up right now.
- Search engines are asked not to list it.
- Player positions update about once a second. The panel leaves out BlueMap's permanent connection for faster updates on the public link, because it would stay open after you turn the link off.

The number of requests per visitor is limited (`RATE_LIMIT_PUBLIC_MAP_PER_MIN`, default 3000 a minute, `0` turns the limit off). The same number counts, separately, for the map in the panel. If the panel is behind a reverse proxy, set `TRUST_PROXY`, or all visitors count as one.

## How the map is shown

The map runs in its own closed-off frame, both in the panel and on a public link. For you that means:

- **An open map follows your sign-in.** It ends when you sign out, or when you may no longer see the server. After a computer has slept, the map loads again by itself.
- **BlueMap doesn't remember its settings,** like the theme or the resolution, from one visit to the next. The place you were looking at is part of the address on a public link, so you can still share it.
- **Marker icons from other websites** still show, as BlueMap allows them. Other content from elsewhere, such as scripts you added to BlueMap that load from another website, doesn't.
- **Player positions** update about once a second, in the panel too.
