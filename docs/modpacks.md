# Modpacks

<!-- description: Install CurseForge, Modrinth, FTB and GT New Horizons modpacks as servers, always pinned to an exact pack version. -->

[← Back to docs index](README.md)

The **Modpacks** page (and the **From Modpack** tab in the [creation wizard](servers.md)) installs a modpack as a server, always **pinned to an exact pack version** so a restart can never silently upgrade the pack out from under you.

![Modpacks](images/modpacks.png)

## Supported platforms

- **CurseForge**: search by name. Needs a CurseForge API key (add it under **Settings → API Keys**).
- **Modrinth**: search by name.
- **FTB**: Feed The Beast packs, through the API only (a numeric pack ID plus an explicit version ID). The panel does not check FTB packs for updates yet.
- **GT New Horizons**: the 1.7.10 expert pack, installed from GTNH's own release index. GTNH picks its Java runtime per pack version (2.8.0+ runs on **Java 25** via bundled lwjgl3ify patches, older releases on Java 21 or 17), and the wizard raises the server's RAM and disk to sensible minimums for it.
- **Custom zip**: not a published pack at all. Upload a **CurseForge modpack export** (the zip with `manifest.json` that CurseForge's app produces for a hand-picked mod set), a **Modrinth `.mrpack`**, or **any zip of mod jars**. The panel resolves the manifest in bulk (or identifies each jar by hash/fingerprint/metadata), previews what fits, and installs everything in one task, including the pack's `overrides/` configs if you opt in. Mods whose authors disallow automated downloads are listed with a browser link and a manual-upload slot instead of failing the install.

On a Modrinth server, saving a config from the **Configs** tab automatically adds that path to the pack's override exclusions and removes it from the previous install manifest's stale-file list. This prevents the pack's bundled default from replacing your edit at startup or deleting it during a pack version update. You can review or change the exclusions in **Settings → Configuration → Advanced Options**.

## How pinning works

When you pick a pack, the panel resolves the exact version, records it, and installs that. On the **Updates** page you'll be told when a newer version is available (unless the server's [update policy](#update-policy) is **Manual Only**); upgrading is a deliberate, guarded action with a pre-update backup and rollback. Stable-tracking servers are never offered a beta. A server's own **Versions** tab answers the other half of the question: which future Minecraft versions the mods it actually has can follow ([updates](updates.md#minecraft-version-compatibility)).

The mod loader version comes with the pack too: the server installs the Forge, NeoForge or Fabric build the pack declares. If a Forge or Fabric CurseForge pack declares one that is too old for its own mods, the **Versions** tab can override it until the pack is fixed; a pack update removes the override, since the new version declares its own ([changing the mod loader version](updates.md#changing-the-mod-loader-version)).

Servers created on very old panel versions (before 0.9.7) could be left _unpinned_, meaning the container image would quietly install the newest pack version on every start. The panel now repairs these at boot: it locks each one to the version that is actually installed (read from the panel's own records or the image's install manifest, never a freshly resolved "latest") and logs an event. If it can't tell what's installed, the server's Settings page shows a warning with a **Pick a Version…** button (CurseForge, Modrinth and GTNH packs) that opens the [version picker](#changing-the-pack-version), and any attempt to save an unpinned modpack configuration is rejected outright.

## Update policy

Each server has an **Update Policy** card on its **Settings → Configuration** tab. It has two parts: one for the modpack and the server software (Minecraft, the loader, the Docker image), described here, and one for [the mods and plugins you added yourself](updates.md#automatic-updates-for-mods-and-plugins). The three options mean what they say. A server without a modpack has no **Auto-Update** in the first part, because there is no pack to update:

- **Manual Only**: nothing ever changes on its own, and the server gets no update badge; the Updates page only names it as one it leaves alone. The "leave me alone" mode: ideal for a hand-tuned or imported pack you never want touched. It doesn't lock the version: [**Change Version…**](#changing-the-pack-version) works under every policy. To be told about new versions and apply them with one click, pick **Notify Me**.
- **Notify Me** (default for new servers): the daily check surfaces available updates as a badge and on the Updates page; applying them is always your click.
- **Auto-Update**: after the scheduled daily check, pending **pack** updates are applied through the same guarded path as a manual upgrade: pre-update backup, health monitoring, and an automatic rollback if the new version fails to boot. A version that was rolled back isn't installed automatically again, so the server doesn't go down for it every night. A newer version is, and you can still upgrade to that one yourself. Updates that would move the server to a different Minecraft version are always skipped with an event instead: converting a world permanently is a decision the panel refuses to make for you. Checking by hand, with **Check All Now** or the check button of a pack, never installs anything.

## Upgrading a pack

From a pinned server you can upgrade to a newer version in one action. The panel takes a backup first, swaps the pinned version, rebuilds the server (re-resolving Java if the new version needs a different runtime), and monitors the first boot, with a generous window for large packs like GTNH that download a couple of gigabytes and build a several-hundred-mod world on first start.

## Changing the pack version

To run a specific version, newer or older, use **Change Version…** on the pack card of the server's **Overview** tab. On the **Modpacks** page, an installed pack has the same button. Its details offer it too: pick a version there and click **Switch to This Version**. Both need the server's **Content** permission, and both are available for CurseForge, Modrinth and GTNH packs (FTB packs have no version list yet). The list shows the 25 newest versions for CurseForge and Modrinth, and every GTNH release.

The switch goes through the same guarded path as an upgrade: a pre-update backup, the new pin, a rebuild and a watched first boot, with a one-click rollback if the server doesn't come up healthy. Your custom mods are carried over, and so are the pack mods you disabled, along with the pack's other install settings (mods forced in, files to ignore, extra projects). Installing a different pack starts those settings fresh, because they only make sense for the pack they were made for.

Each version is listed with the Minecraft version it runs, compared against the version your world was last saved by:

- **Same Minecraft version**: switch after a normal confirmation. Going back to an older pack version can drop blocks and items from mods that version doesn't have, so the backup stays in the Backups tab either way.
- **Newer Minecraft version**: allowed after a confirmation that warns the world is converted for good. The backup taken first is the only way back to the old world.
- **Older Minecraft version**: unavailable. Minecraft cannot load a world on an older version than the one that last saved it, so the panel refuses rather than leaving a server that crashes on boot.

## Unlinking a modpack

A server can leave its pack, for example to move to a Minecraft version the pack doesn't have. **Unlink Modpack…** on the pack card of the server's **Overview** tab takes a backup, then turns the server into an ordinary Fabric, Quilt, Forge or NeoForge server on the exact versions the pack installed. The mods, configs and world stay as they are, and nothing changes on the next start. From then on the Minecraft version, the loader and every mod are yours to change, and there are no pack updates any more.

The pack has to be installed once before it can be unlinked, so start a new server first. GT New Horizons can't be unlinked, because it runs on its own server files.

## How downloads work

Mods, plugins, modpack files and worlds you add in the panel are downloaded by the panel, checked against the checksum the platform published, and kept in its library, so the next server that needs the same file gets it at once.

Files from 4 MB up come through [Mister Download Manager](https://github.com/anefzaoui/misterdownloadmanager), an open-source download manager by the same author that is part of the panel's Docker image. It opens several connections at once and goes on where a dropped connection stopped. In our own test a 140 MB mod took 31 to 36 seconds with it and 89 to 147 seconds over a single connection; how much you gain depends on your line and on the platform. **Settings → Downloads** shows the version in use.

Smaller files, and everything when Mister Download Manager isn't there, go through the panel's own downloader, which also takes over if the other one ever gives up. There is nothing to set up either way. If you run the panel from its source code, get it with `pnpm run mdm` and restart the panel.

A modpack's own mods are the exception: the server's container downloads those itself while it installs the pack.

## Popular modpacks

Before a search, the **Modpacks** page lists the most downloaded modpacks below the installed ones: **Popular on Modrinth**, or **Popular on CurseForge** when that chip is picked and an API key is stored. Modrinth's list leaves out packs made only for the player's game. The order is the site's own download count, not a recommendation, and the panel keeps each list for three hours. When the site can't be reached, the page shows only your installed packs.

## Files you changed in a modpack

A pack update installs the pack's own config files again. On **Modrinth** and **CurseForge** packs, the panel keeps the ones you changed: every file you save on the **Configs** tab, and every file of the pack you save in the **Files** tab, stays exactly as you left it through restarts and pack updates. The **Configs** tab lists them under **Files You Changed**.

Before you update or switch the pack version, the panel compares the two versions and shows which of your changed files the new version changes too. For each one you choose **Keep Mine** (what happens if you choose nothing) or **Use the Pack's**. A file the pack doesn't have at all is always kept. The backup taken before the update has your version of every file, and a rollback puts it back and keeps it again. An automatic update asks nobody, so it keeps all of yours and writes in the history which of them the new version changes.

**Use the Pack's** on the **Configs** tab gives one file back at any time: it gets the content the installed pack version has, and pack updates manage it again.

What this can't do:

- **Files changed any other way** (over SFTP, by a command, or by the mod itself) are not noticed. Open the file in the panel and save it once to keep it.
- **A CurseForge pack whose author doesn't let other apps download it** can't be compared. The panel says so and keeps all of yours.
- **GT New Horizons** replaces its whole `config` folder on an update and leaves the old one beside it in a folder whose name starts with `gtnh-upgrade`. Copy your changes over from there.
- **FTB** packs are installed by FTB's own installer, which has no way to leave a file out. Copy your changes back from the backup.
