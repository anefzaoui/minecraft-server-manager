# Worlds & files

<!-- description: The world library, world uploads and swaps, the mods and plugins tab, and the in-browser file manager. -->

[← Back to docs index](README.md)

## Worlds

The **Worlds** page is the world library: every saved world in one place. **Upload World** takes a `.zip` or `.tar` archive and finds the world inside it automatically, **Save to Library** snapshots a server's live world (it works while the server is running), and each library world can be renamed, downloaded, or installed to any server with **Install to…**. Installing either replaces the server's world (the server must be stopped, and its current world is backed up first) or adds it alongside, to activate later. A compatibility check runs before every install.

A server's own **World → Worlds** tab lists the worlds on that server. From there you can activate another world (with the server stopped), download a world, delete an inactive one, and reset the active world with a new, kept, or custom seed (**Take a Safety Backup First** is already ticked). The **⋯** menu of a world has **Duplicate**, **Copy to Another Server…**, **Rename…**, and **[Shrink…](world-shrink.md)**. The same library sits below, with **Install Here**.

![Worlds](images/worlds.png)

## The file manager

Under a server's **World** section, the **Files** tab is a full in-browser file manager for that server's data directory. List, read, edit, rename, move, copy, delete, and upload files, create folders, and search the text of files under a folder with **Find in Files**: everything you'd normally do over SSH, from the browser. Most of it also works on [several files at once](#several-files-at-once).

![File manager](images/server-files.png)

Text files open in an editor with an 8 MB limit; larger files can be downloaded. Uploads accept up to 20 files at once.

Saving changes only what you typed: the file keeps its line ends (Windows or Unix) and its byte order mark, and saving without a change writes nothing. If the server or somebody else saved the file while you had it open, the panel asks before it replaces the newer one. A file that isn't saved as UTF-8 opens for reading only, because saving it would damage its special characters. Download it, edit it on your computer, and upload it again. The Raw view of **Configs** works the same way.

### Staying inside the sandbox

Every file operation is confined to the server's own data directory. The panel resolves each path and refuses anything that would escape: `..` traversal, absolute paths, and even symlinks that point outside the directory (including dangling ones that don't exist yet). A mod or plugin can't plant a link to trick the file manager into reading or writing elsewhere on the host.

## Mods

For modded and plugin servers, the **Mods** tab manages the mod set: browse and add mods, and see what's installed. On a server that runs plugins, such as Paper, the tab and its buttons say **Plugins** instead. Each installed mod can be updated and disabled from its row, and the row's **⋯** menu can ignore that update, [revert](updates.md#undoing-a-mod-update) the mod, or delete it. **Update All** applies every available update with one restart. On a modpack server, mods you took out of the pack are listed under **Left Out of the Pack**, where **Include Again** brings one back at the next start. Mod and pack updates also surface on the [Updates](updates.md) page.

### Adding mods

![Mods](images/mods.png)

Five ways in, all from the Mods tab toolbar:

- **Search Mods**: search **Modrinth or CurseForge** (the CurseForge chip appears once an API key is stored under **Settings → API Keys**), and on plugin servers also **Hangar** (PaperMC's own plugin registry) and **SpigotMC** (via Spiget's CDN proxy), both keyless. A **Datapacks** tab searches Modrinth's datapacks. Everything is filtered to the server's loader and Minecraft version (a checkbox also shows builds not listed as compatible, at your own risk); Quilt servers automatically see fabric-tagged builds too, since Quilt runs Fabric mods. Results already on the server show an **Installed** badge. If a CurseForge author disallows automated downloads (or a SpigotMC resource is hosted off-site), the panel says so up front and offers an **Open CurseForge** (or **Open SpigotMC**) + **Upload Jar** path instead of failing mid-install.

  ![Hangar search](images/mods-search-hangar.png)

- **Import Zip**: one button, three shapes, auto-detected:
  - A **Modrinth modpack (`.mrpack`)**: every pinned file is canonicalized back into its Modrinth project via hash lookup (so imported mods keep real names, icons, and stay update-checkable; files Modrinth doesn't know install from the pack's own URL), verified against the pack's sha512 checksums while downloading, and previewed with fit verdicts. Client-only files are skipped visibly, and both override trees (`overrides/`, then `server-overrides/`; the server-specific copy wins) can be applied.

    ![mrpack import](images/mrpack-import.png)

  - A **CurseForge modpack export** (the zip CurseForge's app produces, with `manifest.json`): every pinned mod is resolved in bulk, previewed with warnings (wrong loader/MC for this server, files no longer on CurseForge, mods that need a manual download), and installed with real progress. The pack's `overrides/` (configs, scripts) can optionally be applied too; any file that would be overwritten is backed up first into `.import-backups/<timestamp>/` inside the server folder.
  - A **plain zip of jars** you collected yourself: each jar is identified (Modrinth hash match → CurseForge fingerprint → the jar's own metadata) and judged against the server (_fits / wrong loader / wrong MC version / already installed / unidentified_), so you pick what actually belongs before anything installs.
- **Add by URL**: paste almost anything: Modrinth, CurseForge, Hangar, or SpigotMC project pages, a GitHub repo or release URL (a bare `owner/repo` works too; GitHub installs prefer the newest stable release and skip `-sources`/`-javadoc` sidecar jars), a bare Modrinth slug, or any direct `.jar` URL. The panel resolves the right build for the server's loader and MC version.

  ![Add by link](images/mods-add-by-link.png)

- **Upload Jar**: a jar from your computer, for example one an author doesn't allow the panel to download. Uploaded jars are identified the same way, so they keep their real name, version, icon, and become update-checkable.

- **Add Collection**: every mod of a [Modrinth collection](#mods-from-a-modrinth-collection) that fits the server, from one link.

Every registry install is **checksum-verified while it downloads**: the stream is checked against the strongest digest the registry publishes (sha512 → sha256 → sha1 → md5) and a mismatch aborts before anything lands on the server. Large files come through a [download manager](modpacks.md#how-downloads-work) that goes on after a dropped connection.

A whole zip (`.mrpack` included) can also **create a server**: in the wizard's **From Modpack** tab, upload it and the pack manifest (or a majority vote across the identified jars) fills in the loader, Minecraft version, and loader build.

### Popular mods, before a search

**Search Mods** opens with the most downloaded mods (or plugins) that fit the server's loader and Minecraft version, under the heading **Popular on Modrinth**, or **Popular on CurseForge** when that chip is picked. Modrinth's list leaves out mods that only run in the player's game. It's the site's own download count, not a recommendation. The panel keeps each list for three hours, and when the site can't be reached the window simply waits for a search. Clearing the search brings the list back.

### Mods from a Modrinth collection

**Add Collection** on the Mods tab takes the link of a **public** [Modrinth](https://modrinth.com) collection (**Add by URL** accepts the same link) and shows what's in it before anything is installed:

![What is in a Modrinth collection](images/mods-collection.png)

- **Ready to Install**: everything with a version for this server's loader and Minecraft version, ticked. Untick what you don't want.
- **Added Because Others Need Them**: the required dependencies of what is ticked. They are installed along with it.
- **Can't Be Installed**: the rest, each with its reason, such as no version for this Minecraft version, a different loader, a mod that only runs in the player's game, a shader, or a modpack.
- **Already Installed**: what the server has, from Modrinth or elsewhere. A library that is there but turned off doesn't count for the mods that need it: turn it on first.

The install runs as one task with progress, through the same checks as any other install: checksums, the shared library, and the disk quota, which is checked for the whole set before the first download. A mod that fails is listed with the reason at the end, together with any mod that needs it. Restart the server to load the new mods.

A big collection is shown 100 projects at a time, and one install takes one such part. Modrinth doesn't say whether a collection is private, empty, or deleted, so the panel can't either: set it to public and check the link.

In the create wizard, **Add Collection** on the **From Mods** tab adds a collection's mods to your selection, matched to the loader and Minecraft version picked there. A new server starts with up to 50 picked mods; add more from its Mods tab later.

## Several files at once

Every row in the file manager has a checkbox. Tick the files and folders you want, and a bar appears at the bottom of the list with how many are selected and what you can do with them: **Download as Zip**, **Move to…**, **Copy to…** and **Delete**.

- **Shift** and a click takes every row between the last one you ticked and this one. The checkbox at the top of the list (**Select All** on a phone) takes the rows on this page. In a folder with more pages, the bar then offers **Select All** with the number of all of them. With the keyboard, move with **Tab** and tick with **Space**.
- The **X** in the bar or the **Esc** key clears the selection.

Each item is checked by itself. When some can't be done, for example because a file with the same name is already there, the rest still is, and a list says which ones failed and why. After a delete the failed ones stay selected, so you can try them again.

A zip can hold up to 2 GB and 20,000 files; for a whole server, [make a backup](backups.md) instead. Links are left out of a zip. If a file disappears while the zip is being made, as can happen on a running server, the zip contains a `NOT-INCLUDED.txt` that names it.

## Links inside a world or folder

A link (a symlink, or a junction on Windows) points to files somewhere else. Copies leave links out: a duplicated world, a copy to another server, a world saved to the library or uploaded as a `.tar`, a download, a blueprint with its world, and copies in the file manager. A link could lead anywhere on the machine, and two worlds that share the same files would damage each other.

The panel names what it left out when the copy is done, and in the server's history. The original keeps its links. If the copy needs those files, copy them into the original's folder in place of the link first.

## Finding things in a long mod list

The **Mods** tab lists every mod, plugin, and datapack in one table. Search it by name or file, sort it by any column, and press a chip above it to see only the disabled ones, the pinned ones, or the ones with an update. **Enable** or **Disable** and the update arrow are on each row, and the **⋯** menu holds the rest: ignore an update, pin, revert, and delete.

To add several in one go:

- **From your computer:** drop the jar files anywhere on the tab, or pick them all with **Upload Jar**. They are added one after another, and a file that can't be added is named with the reason while the others still go in.
- **From a search:** **Search Mods** stays open after an install, so press **Install** on the next one.

Restart the server once at the end to load them all.

The **Configs** tab has a search too, for mods or plugins and for files. Those without a config file are listed at the end. A long config file gets its own search for settings.

## Changing a mod's config file

![The config files of every mod](images/server-configs.png)

Open a file on the **Configs** tab to change its settings in a form, or press **Raw** to edit the text itself. **Save Changes** replaces only the values you changed. Comments, order, and everything else in the file stay as they are, and saving without a change writes nothing.

![A config file as a form](images/config-form.png)

If the server or somebody else saved the file while you had it open, the panel asks **Save over the newer file?** first. **Save Anyway** replaces their changes with yours. To keep theirs, cancel, close the file, and open it again.

Most mods and plugins read their config at the next start, so restart the server afterwards.

A `.jar` or `.zip` that is damaged or was cut off is refused with its name, and the others of the same upload or zip are added. The panel looks at the list of files at the end of the archive, so this is quick for large files too. Download the refused one again.

## Folding World Controls

On a wide screen, **World Controls** stands beside every tab of a server. The button in its corner folds it to a narrow strip, and a click on the strip opens it again. Your browser remembers the choice for all tabs. Until you choose, it is open on **Overview**, **Console**, **Chat**, **Players**, and **World**, and folded on the other tabs, where lists and forms need the width.
