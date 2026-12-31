# Updates

<!-- description: Track and apply updates to Minecraft versions, modpacks, mods and plugins across every server, with a policy per server. -->

[← Back to docs index](README.md)

The **Updates** page tracks what's out of date across your fleet in one place:

- **Modpack** versions ([modpacks](modpacks.md)) against Modrinth / CurseForge / the GTNH release index.
- **Custom content** you added yourself (mods, datapacks, resource packs, plugins), each against its source: Modrinth, CurseForge, Hangar, SpigotMC (Spiget), or GitHub Releases. GitHub lookups use ETag revalidation, so daily checks barely touch its rate limit.
- **Docker image** staleness: each server container's image ID against a freshly pulled tag (deduplicated across servers on the same tag), offered as an update that only rebuilds the server. The image carries Java itself, so this is also how security fixes for Java reach a server. A new server gets a current image by itself; an existing one keeps the image it was built with until you update it here. When a newer image fixes a critical hole in Java, the panel says so on this page and on the server's Overview whatever the server's update policy is, and the button there rebuilds the server. It still never rebuilds by itself.
- **Standalone version pins**: for a server with no managed pack, an explicit `mc_version` pin against Mojang's manifest, and an explicit loader-build env var (`PAPER_BUILD`, `FORGE_VERSION`, and the like) against the loader's registry. Paper builds come from PaperMC's current **Fill v3 API** (the legacy v2 endpoint stopped receiving new Minecraft versions). On a server with mods, a newer Minecraft version is only offered once a [version check](#minecraft-version-compatibility) has shown that every installed mod has a build for it. A pinned Forge server is offered Forge's recommended build, never a build older than the one it is pinned to, and a server pinned to a release is never offered a pre-release (one already on a beta can be offered a newer beta or the release). Applying a loader build takes a pre-update backup first. Changing a server's Minecraft version, here or any other way, clears a pinned Forge, NeoForge, Paper or Purpur build number, because a build is made for one Minecraft version. A build chosen together with the new version is kept, and so is a keyword such as `latest`, since it follows the version by itself. Fabric and Quilt loader pins stay too: those loaders don't depend on the Minecraft version. The server's history says what was cleared. To pick a specific build yourself, see [changing the mod loader version](#changing-the-mod-loader-version).

![Updates](images/updates.png)

## How it works

The panel checks each server's pinned versions against the upstream source and lists anything with a newer release. A matching count also appears on the [dashboard](dashboard.md)'s "Updates available" tile.

Checks run daily on a default [schedule](schedules.md) and on demand with **Check All Now**, for anyone with the Content [permission](users-and-roles.md) on at least one server. To update several mods, plugins, datapacks, or resource packs at once, tick them and press **Update Selected**: the servers take turns, and each one that is running restarts once. Modpacks and server software are updated one by one, because each has its own questions. **Ignore** on a row stops offering that particular version; a newer one is offered again. Update **policy** is per-server: the panel notifies you (the default for new servers), applies pack updates itself, or leaves everything to you; those manual servers are only named above the list, except for a Java security fix ([update policy](modpacks.md#update-policy)).

![Several updates ticked, with Update Selected below](images/updates-selected.png)

## Minecraft version compatibility

A newer Minecraft version is no use if your mods cannot come with you. Each server has its own **Versions** tab (under Mods) that answers that question:

- The version the server runs now, and the **highest version every installed mod has a build for**.
- One collapsible row per future Minecraft version, with how many mods are ready and how many have nothing published yet. Open a row to see which mods would be left behind, and which are fine.

![Version compatibility](images/server-versions.png)

Press **Check Future Versions** to run it. Nothing scans on its own: a check reads every jar in the server's mods folder and asks Modrinth and CurseForge about each one, so it only ever happens when you ask. Progress and partial results are written as it goes, so closing the page or refreshing loses nothing, and a check cut short by a panel restart says so and offers to run again. Everything an interrupted check had already worked out is kept, so running it again does not redo that work.

A report only describes the server it was made for. Change the Minecraft version, the loader, or the mods themselves (add one, remove one, update one) and the report is marked out of date and stops being used, until you run the check again.

Mods are identified from the modpack's own file list where there is one, and otherwise by the file's content, the same way a launcher recognises a jar. Two kinds of mod cannot be answered for, and neither is guessed at:

- **Could not be identified**: a hand-built jar or a private build that neither registry recognises.
- **Could not be checked**: a mod from GitHub Releases, Hangar or SpigotMC, or one whose project has been taken down. These publish no list of which Minecraft version each build is for.

While either is installed, the panel will not offer a one-click Minecraft version update at all, because it cannot honestly say what would break. Applying a version above what the mods support is refused, and names the mods blocking it.

Mods you have **disabled** take no part: the server does not load them, so turning a mod off is a real way past a blocker. Turning one on or off marks the report for re-checking.

This covers servers that run mods: Fabric, Forge, NeoForge and Quilt. Paper-style plugin servers keep the plain newest-release behaviour and have no Versions tab, because two of the registries plugins come from publish nothing a check could read.

![A version opened, showing which mods would be left behind](images/server-versions-expanded.png)

Opening a version lists the mods with no build for it first (the ones that decide the answer) and keeps the ready ones behind a click. Big packs load a page of mods at a time, so a 300-mod server opens as fast as a five-mod one.

## Changing the mod loader version

The **Versions** tab also has a **Loader Version** card. It shows which Forge, NeoForge, Fabric, Quilt or Cleanroom build the server has installed and, where it can be changed, a picker to switch to another one.

- **A Forge, NeoForge, Fabric, Quilt or Cleanroom server** can run any published build. The picker lists the recent builds for the server's Minecraft version, with Forge's recommended and latest builds labelled. **Other Build…** takes any older one by its number, and **Default** goes back to letting the server pick.
- **A Forge or Fabric CurseForge modpack** installs the loader version its own manifest declares, so the usual way to change it is to update the pack. When the pack itself lists the wrong version (a mod inside it asks for a newer Forge than the pack installs), the card can override it, and **The Modpack's Version** removes the override again. Updating the pack also removes it, because the new version declares its own loader. If the new version still lists the wrong one, set the override again.
- **A NeoForge CurseForge modpack, or a Modrinth modpack,** shows its loader but cannot be overridden: the server image only applies the override to Forge and Fabric packs. Its loader follows the pack version, so update the pack instead. An FTB pack's loader can't be changed here either. Its card usually doesn't appear, because FTB's own installer keeps records the panel does not read.

The panel checks that the build exists before it asks you anything. A Forge or NeoForge build is made for one Minecraft version, so on a server that follows the newest release, pinning one also keeps the server on the Minecraft version it runs now (the confirmation says so). Choosing **Default** afterwards removes the pin but keeps that Minecraft version. A server that followed the newest release may also move to a different Java image when it is rebuilt, the one that version needs. Such a server that has never started is asked to start once first, so the panel knows that version. Forge skips build numbers (there is no 47.4.14 between 47.4.13 and 47.4.15), so a mod that "requires 47.4.14 or above" is satisfied by the next build up, and the refusal names it. A change takes a pre-update backup, then rebuilds the server. The new build is installed the next time the server starts, and the card says so until then.

## Undoing a mod update

Updating a mod or plugin yourself takes no backup, but every build it is updated from stays in the shared library, so an update that breaks something is reversible. Open the **⋯** menu of its row on the **Mods** (or **Plugins**) tab and choose **Revert to the Earlier Build…** to put the previous build back. There is no download, so it works even if the project has since been pulled from its registry. The build you reverted away from stops being offered until a newer one appears.

![Revert a mod to the build it was updated from](images/mods-revert.png)

## Applying an update

Updates are never silent. When you choose to update a pack (or [switch it to another version](modpacks.md#changing-the-pack-version), older ones included), the panel:

1. Takes a **pre-update backup** (so it's reversible; by default the last 10 pre-update backups per server are kept, see [retention](backups.md#retention)).
2. Re-pins the exact new version.
3. Rebuilds the server, re-resolving the Java runtime if needed.
4. Monitors the first boot, with a per-platform time budget.

If it doesn't come up healthy, you roll back to the pre-update backup. An update never goes back to an older version by itself: when a pack's site takes down the version you run, the older one that is left is not offered as an update. A stable-tracking server is never offered a beta, and the changelog link points at the real per-version diff where the source provides one. A failed update is also sent to Discord if [notifications](integrations.md#discord-notifications) are set up.

## Servers that follow the newest version

A server set to LATEST installs the newest finished version of its type whenever it starts. The Updates page compares what is really installed with that version and lists the server when it is behind. Updating takes a backup first, and the server stays on LATEST. A stopped server installs the new version at its next start, and stays in the list until then. With mods installed, the update is only offered when every mod has a build for the new version, the same rule as for any other server.

To move such a server to a version of your choice, or to a beta, see [Changing the Minecraft version](servers.md#changing-the-minecraft-version).

## Automatic updates for mods and plugins

The **Update Policy** card on a server's **Settings → Configuration** tab has a part of its own for the mods and plugins you added: **Manual Only**, **Notify Me** or **Auto-Update**. Until you choose one, mods behave as they always did: quiet when the server's other policy is **Manual Only**, a badge otherwise. Only an **Auto-Update** chosen here ever installs a mod by itself.

![The Update Policy card](images/update-policy.png)

After the scheduled daily check (never after **Check All Now**), and after a pack update if there is one, the panel then:

1. Downloads the new builds while the server keeps running.
2. Takes a **pre-update backup**. These are counted apart: the newest 3 stay, and they never push out the backup from before a pack update.
3. Stops the server, players or not, swaps the files and starts it again: one restart, however many mods there are. Move the [daily check](schedules.md) to a quiet hour if that suits your players better. A mod you removed, disabled, pinned or changed in the meantime is left as you made it.
4. Watches until the server is up. If it goes down instead, the old files go back and the server starts on them.

The world stays as it is when an update is put back, with one exception: if the server had already opened the world with the new files and then went down, a mod may have changed it, so the backup is restored too. That undoes what was played since the backup, and the history says so.

Paper and its relatives also start with a broken plugin. The panel therefore reads the server's log after a plugin update and puts back the plugins that report an error, while the others stay. When the log doesn't settle it, the history says that too.

The history names every mod with its old and new version, or says what was put back. A failed update also reaches Discord if the integration is set up.

When several mods went in together and the server went down, nobody knows yet which one it was. All of them go back, and on the following days the panel tries them one at a time. A build that fails alone isn't tried again. The **Mods** tab says so under **Not Updated Automatically**, and a newer build gets a new chance.

Some cases are left to you:

- **You stop or restart the server while the update waits for it.** It stays the way you want it. Nothing is put back, and the history says the update couldn't be confirmed.
- **The server is still loading when the time is up** (10 minutes, 20 for a modpack). It may just be slow, so nothing is put back. You get an alert and decide.
- **The server doesn't come up with the old files either.** You get an alert, and no mod updates itself on this server until somebody has started or restarted it.
- **The panel itself is restarted in the middle.** It finishes when it is back: the old files go back if the swap wasn't complete, and the server is started again. It never restores a world at that point, because people may have played since.

Some updates always wait for you. The **Mods** tab lists them under **Not Updated Automatically**, with the reason:

- A build that needs another mod which isn't on the server.
- Mods from **GitHub** and **SpigotMC**, and builds on **Hangar** without a version, because nothing says which Minecraft version they are for. CurseForge files whose author only allows downloads by hand wait too.
- A mod whose installed build is no longer on its site, so the panel can't tell what the new one needs.
- **Datapacks and resource packs**. A broken one doesn't stop a server from starting, so the panel could not notice.

A build that isn't made for your Minecraft version, your loader or your server software (one for Folia only, on a Paper server) isn't offered at all, and neither is one older than what you have. A beta or alpha is only offered while you run one yourself. This goes for the badge as well as for automatic updates.

A server that [sleeps](servers.md#sleeping-servers) is started for its update and falls asleep again by itself. From the backup on, joining doesn't start it, and players are asked to try again in a few minutes.

Nothing is updated while the server is off, is not healthy, or has saved settings waiting for a rebuild. A server that follows the newest Minecraft version is left alone too: pick a fixed version first.

To keep one mod out, open the **⋯** menu of its row on the **Mods** tab and choose **Pin on This Version**. An update you ignored is skipped as well, until a newer one appears.

## Updating the panel itself

Everything above is about your servers. The panel has its own version, on the **Settings** page under **Panel version**. Only admins can use it. Press **Check for Updates** to see the version you run, the newest one, and a list of released versions with a link to each one's release notes.

What you get for a version depends on how the panel was installed:

| Installed with                                           | What Settings offers                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| Docker Compose or `docker run`, with the official image  | An **Update** button                                                        |
| Podman (a quadlet, `podman-compose`, or `podman run`)    | The command for your install, to copy                                       |
| From source                                              | The command for your install, to copy                                       |
| An image you built yourself, or one pinned by its digest | The command for your install, to copy                                       |
| Portainer, Unraid, CasaOS, TrueNAS, Swarm, or Kubernetes | The reason there is no button. Update it in that tool, which would undo it. |

There is also no button when the panel can't be sure that the update would work or could be undone, for example when its container was started with `--rm`, has no restart policy, or doesn't have the Docker socket mounted. The page always says which it is.

### With the button

The panel downloads the new version while it goes on running, saves a [snapshot of its database](backups.md#going-back-to-an-older-panel-version), and restarts. It is away for a minute or two, and the page loads again by itself. Your Minecraft servers keep running all the time.

The new container gets everything yours has: folders, ports, environment, networks, labels, and limits. The old one is only deleted once the new one works. If the new version doesn't answer within five minutes, the panel goes back to the old version with its database as it was, and Settings says why. Start, result, and who did it are in [Activity](activity.md).

The update waits for nobody: while a backup, a restore, an installation, or any other task runs, it is refused and you can try again when that is done.

**Your Compose file or `docker run` command is yours, so the panel never edits it.** What that means for you depends on the image in it:

- **`:latest`, and you update to the newest version:** nothing to do. A later `docker compose up -d` leaves the panel alone.
- **`:latest`, and you pick another version:** set the image to that version in your file, for example `ghcr.io/anefzaoui/minecraft-server-manager:v0.15.0`. Otherwise the next `docker compose pull` brings the newest one back.
- **A fixed version such as `:v0.15.0`:** set it to the version you updated to. A plain `docker compose up -d` leaves the panel alone until you do, but anything that makes the container again, such as `docker compose down` and then `up`, would start the old version on the newer database.

The confirmation tells you which of these is yours, with the exact line.

### By hand

With the Linux installer, run the same command again. It keeps your data and settings.

With Docker Compose, in the folder of your Compose file (in Portainer or Dockge, pull the image again and redeploy the stack):

```bash
docker compose pull
docker compose up -d
```

With `docker run`, pull the image, move the old container out of the way, and use the same command as the first time:

```bash
docker pull ghcr.io/anefzaoui/minecraft-server-manager:latest
docker stop minecraft-server-manager
docker rename minecraft-server-manager minecraft-server-manager-old
```

Delete `minecraft-server-manager-old` once the new one works. With a [Podman quadlet](podman.md):

```bash
podman pull ghcr.io/anefzaoui/minecraft-server-manager:latest
systemctl --user restart msm.service
```

From source, in the folder of the panel, with the version you want. Restart the panel afterwards:

```bash
git fetch --tags
git checkout v0.15.0
pnpm install --frozen-lockfile
pnpm run build
```

If a file or command names a fixed version, change it there first.

### Going back to an older version

An older version can't read the database of a newer one, so going back always means going back to a panel snapshot from that version or an older one. With the button, pick the older version in the list: the confirmation says which snapshot it uses. Everything the panel recorded since that snapshot is lost: accounts, settings, schedules, and history. Servers you created since are not listed anymore, but their files stay in the data folder. Three more things to know:

- **What the panel knows about each server goes back too:** its Minecraft version, modpack, ports, and memory. Its world and its container stay as they are now, so the two can differ. If a server got a newer Minecraft version since the snapshot, the confirmation names it. Set its version to what it is now before you change or rebuild it: Minecraft can't open a world on an older version, and trying can damage the world. If the version you go back to can update itself from Settings, it refuses such a rebuild. Older ones don't.
- **Accounts you deleted and API keys you cancelled since the snapshot work again.** Delete and cancel them once more.
- **Everybody is signed out,** and signs in with the password they had then.

The database you leave is saved as a snapshot too, so you can undo it. If there is no snapshot from that version or an older one, there is no way back to it, and the page says so.

Without the button, all of this is the same, except that nobody is signed out. Follow [the steps by hand](backups.md#going-back-to-an-older-panel-version), and use the image or the source code of the older version.

### If the panel doesn't come back

If the machine loses power or Docker is restarted in the middle of an update, the panel sorts it out by itself the next time it starts: it finishes the update if the new version already works, and goes back to the old one if not.

Leave the panel's containers alone while an update runs. If you run `docker compose up -d` in the middle of one, Compose removes the new container, so the update ends there and you keep the version you had. The two versions never use the database at the same time.

If you make a new container with the panel's name in the middle of an update, the update can't use that name. The new version then keeps running as `minecraft-server-manager-new`, your container is left alone, and Settings says how to clear it up. Do that soon: after a restart of the machine both may start, and the older version could open the newer database.

If there is no panel after some minutes, these two commands start the version you had. Use your own container's name:

```bash
docker stop minecraft-server-manager-new
docker start minecraft-server-manager
```

They delete nothing. The old panel puts its database back if the new version had changed it, and removes the new container. If the first command says there is no such container, that is fine. If the second one says it, the update was already through: start the new one again with `docker start minecraft-server-manager-new`.
