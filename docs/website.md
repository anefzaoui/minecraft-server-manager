# The website

The public site at **https://minecraft-server-manager.com** lives in [`website/`](../website/) and is
built from this repository. It is the marketing hub plus a rendered copy of these docs, in 30
languages, deployed as static files to GitHub Pages.

## What it is made of

| Piece                 | Where                                                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static site generator | [Astro](https://astro.build) 7                                          | Zero client JavaScript by default; images resized to WebP at build time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Docs shell            | [Starlight](https://starlight.astro.build)                              | Sidebar, search (Pagefind, offline), per-locale UI strings, RTL support.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Styling               | Tailwind v4, `website/src/styles/site.css`                              | The game's own UI language, drawn from scratch: bevelled stone buttons, inventory-slot panels, tiled block textures, an XP-bar divider, item-tooltip callouts. Jersey 15 (OFL, a pixel face that stays legible at label sizes) for headings and labels, IBM Plex Sans body. No gradients, no rounded corners. Two themes, day and night (`data-theme="dark"`): the visitor's own choice wins, and without one the system's setting decides, on the marketing pages and in the docs alike (both keep it under `starlight-theme`). White text sits on green 600 or `--color-btn`, never on a lighter green, so it keeps 4.5:1. |
| Copy                  | `website/src/i18n/en.json`                                              | English is the source of truth. Other locales are translations of it, committed next to it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Locales               | `website/src/i18n/locales.js`                                           | The one list every other piece derives from (routing, sitemap hreflang, language menu, translation script).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Docs pages            | generated from `docs/*.md`                                              | `website/scripts/sync-docs.js` copies them on every build, adds front matter, rewrites GitHub-relative links. Never edit the copies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Changelog page        | generated from `CHANGELOG.md`                                           | Same script. English only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Screenshots           | `docs/screenshots/*.png`, `docs/images/**/*.png`                        | Imported straight from the docs so there is one copy. Marketing pages take them through Astro's image pipeline. Docs pages get a WebP copy (made by `sync-docs.js`, at most 1600 px wide) with its width and height, set after the build by `website/src/lib/doc-images.js` in every language; the PNGs stay out of `dist/`.                                                                                                                                                                                                                                                                                                 |
| Landing pages         | `website/src/components/LandingPage.astro`, `website/src/lib/routes.js` | Server types, guides and comparisons. One component renders every page from its `en.json` key; `HUBS` in `routes.js` lists them. See "Landing pages" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Social cards          | `website/src/lib/og.js`, `website/src/pages/og/[...card].png.js`        | A 1200x630 PNG per page, drawn at build time in the site's look (satori lays it out with the bundled OFL fonts in `src/assets/og-fonts/`, sharp rasterises). English copy; every locale of a page shares its card.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Lightbox              | `website/public/vitrine/`, `website/src/components/Lightbox.astro`      | Screenshots open big over the page: the home page's (one group), each list on `/screenshots/`, a landing page's, and every docs picture. [Vitrine](https://github.com/anefzaoui/vitrine), vendored unmodified at the commit `vitrine.lock.json` pins; `scripts/vitrine-check.mjs` (in `check`) fails if a file was edited, so change Vitrine upstream and fetch it again (with Vitrine's `tools/vendor.mjs fetch website/public/vitrine --lightbox=<sha>`). Words under `lightbox` in the copy; the game look in `src/styles/vitrine-theme.css`. A screenshot's link still works with no script.                             |
| Install tutorial      | `website/src/components/InstallTutorial.astro`                          | Simple (the commands for Linux, Windows or macOS) and Advanced (Compose, Portainer/Dockge, source, PM2/systemd), numbered steps, copy buttons. Two inputs (data folder, host) rewrite every command and the panel URL live; tabs are radios so they work without JavaScript. Commands live in the component, the prose in `en.json` under `tutorial`.                                                                                                                                                                                                                                                                        |
| Illustrations         | `website/src/assets/gen/*.webp`, `website/scripts/gen-images.js`        | Original art generated through OpenRouter (see below) and committed as WebP. `website/src/data/art.js` looks them up by id; a missing picture just renders nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Textures              | `website/public/textures/*.png`, `website/scripts/textures.js`          | Procedural 16x16 tiles (grass, dirt, stone, planks, cloud, heart) in the palette, byte-identical on every run. No Mojang assets anywhere on the site.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Hosting               | GitHub Pages                                                            | `website/public/CNAME` holds the domain. `.github/workflows/website.yml` builds and deploys on push to `main`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

**Licences.** The panel and the site are MIT. The vendored Vitrine files (`website/public/vitrine/`
and `website/scripts/vitrine-check.mjs`) are GPL-3.0-or-later: separate files, used unmodified, each
naming its source ([anefzaoui/vitrine](https://github.com/anefzaoui/vitrine)) in its first lines. The
panel itself (everything outside `website/`) doesn't use them and is unaffected.

## URL layout

- `/` `/features/` `/screenshots/` `/install/` `/faq/` `/changelog/`: marketing pages.
- `/servers/…` (Paper, Fabric, Forge, Vanilla, Modpacks), `/guides/…` (a modpack server for friends,
  Raspberry Pi, home server, leaving paid hosting, several servers), `/compare/…` (Pterodactyl, Crafty
  Controller, AMP, MCSManager, PufferPanel): landing pages, each group with a hub page at its root. The
  `/compare/` hub also has a table of every panel side by side.
- `/docs/…`: one page per file in `docs/`, `docs/README.md` becomes `/docs/`.
- Every locale except English is prefixed: `/ar/`, `/fr/docs/backups/`, … English has no prefix.
- `/og/<page>.png`, `/og/<hub>-<slug>.png`, `/og/docs/<slug>.png`: social cards.
- `/sitemap-index.xml`, `/robots.txt`, `/404.html`, `/site.webmanifest`, `/apple-touch-icon.png`, `/icon-512.png`.
- `/changelog.xml`: an Atom feed of the releases in `CHANGELOG.md` (`website/src/pages/changelog.xml.js`),
  linked from every page's head and from `/changelog/`.
- `/llms.txt` and `/llms-full.txt` ([llmstxt.org](https://llmstxt.org)): what the panel is, its pages and
  docs, and in the full file every doc, the FAQ and the latest release notes as Markdown. The key facts at
  the top are `website/src/data/llms-head.md`; keep them true when a feature changes.

Every page carries a canonical URL, `hreflang` alternates for all locales plus `x-default`, Open
Graph and Twitter card tags with its own card image, and JSON-LD: `WebSite` and `Organization`
everywhere, `SoftwareApplication` on the product pages, and `BreadcrumbList`, `FAQPage`, `HowTo`,
`ItemList` and `TechArticle` where they apply. Docs pages get theirs from the Starlight route
middleware in `website/src/routeData.js`, which also sets each doc's "Last updated" date and its
`dateModified` from the last commit to its source in `docs/` (`website/src/lib/gitDates.js`; the workflow
checks out the full history for this). The sitemap repeats the alternates, with `<lastmod>` on docs pages
and the changelog, where the date is real. FAQ answers name the brands their pills show, so the
structured answer reads on its own. Titles drop the " · Minecraft Server Manager" suffix when it would
push them past 65 characters.

`site:verify` (`website/scripts/verify-dist.js`) fails the build when any of this is missing or wrong:
a title or description (empty, duplicated within a language, or too long in English), a canonical that
is not the page itself, Open Graph or Twitter tags, hreflang alternates that are missing, point at pages
that were not built or do not link back, a sitemap entry or alternate out of step with the pages, JSON-LD
that does not parse or lacks the fields its type needs, more or fewer than one `<h1>`, no `<main>`, an
`<img>` without `alt`, `width` and `height`, an internal link or `#anchor` that leads nowhere (pages, the
feed and llms.txt), or a social card that is not 1200x630. `VERIFY_ALL=1` lists every failure instead of
the first 40.

## Commands (from the repo root)

```bash
pnpm run site:dev        # dev server with hot reload (syncs docs first)
pnpm run site:build      # production build into website/dist
pnpm run site:preview    # serve website/dist locally
pnpm run site:check      # astro check (types + template errors)
pnpm run site:verify     # post-build checks: SEO tags, cards, hreflang, JSON-LD, sitemap, links, title length
pnpm run site:translate  # translate changed English source into every locale (see below)
```

`website/dist/`, the synced docs copies and the Astro cache are gitignored. The build is fully
offline: no fonts, scripts or translations are fetched at build or run time.

## Translations

Translations are produced by `website/scripts/translate.js` and **committed**, so the build never
needs an API key and every string can be reviewed in a pull request.

- Provider: OpenRouter, `google/gemini-2.5-flash-lite` by default (`--model=<id>` to override; a unit
  that hits the token cap is retried once on `google/gemini-2.5-flash`). The whole site is well under
  a dollar. Key: `OPENROUTER_API_KEY` in `website/.env`.
- Source units: each top-level key of `en.json`, the docs sidebar group labels, and for each synced
  doc two units: the body (markdown, no front matter) and the front matter (title + description) as
  a small JSON unit, written to `website/src/i18n/docs-meta/<lang>.json` and merged into the file.
  Sending the front matter inline made the model rewrite it as a code block, so it never is.
- `website/src/i18n/translation-manifest.json` stores the hash of the English text each translation
  came from. Only units whose English changed are re-sent, so a typo fix costs cents.
- `--dry-run` prints the pending work and the estimate, `--locales=ar,fr` and `--only=docs` narrow
  the run; eight requests run in flight.
- Every result is validated before it is written: identical JSON shape, same code fences, same link
  targets, same headings. A result that fails is reported and skipped; re-run to retry only those.
- `UNTRANSLATED_DOCS` in the script lists docs that stay English on purpose (today only this
  page: its wide tables make every model loop, and its readers are maintainers).
- A new section in a doc goes last until the translations have it. Translated pages keep the English
  anchors by counting headings, so a new section in the middle would shift every link after it.
- A locale with no translation yet still renders: marketing pages fall back to English key by key
  and show a one-line notice; Starlight shows its own "not translated yet" notice on docs pages.

Workflow after editing English copy or a doc: commit the English change, run
`pnpm run site:translate`, then `pnpm run format` (the script writes JSON-style quotes, Prettier
wants single quotes in the front matter, and CI checks formatting), review the diff, commit the
translations. The script reads either quoting back.

## Brands and pills (the "boast, don't bury" rule)

Anything the panel works with is never listed inside a sentence. `website/src/data/brands.js` holds
one entry per registry, server type, modpack source, platform, integration and checksum; `Pill`,
`PillRow` and the `WorksWith` strip on the home page render from it. Logos come from
[Simple Icons](https://simpleicons.org) (CC0) where one exists; everything else gets a generated
pixel item icon (`icon-<id>`). Copy items carry a `pills: [ids]` array instead of naming things in
their `body`. Brand names are never translated. A brand with an `href` is a link.

## Generated illustrations

`website/scripts/gen-images.js` creates every illustration (hero panoramas, card scenes, section
banners, sprites, the 404 scene) through OpenRouter's image models and writes them to
`website/src/assets/gen/` as WebP (sprites lossless, scenes at quality 86). The files are
**committed**, so builds never call the API.

- Key: `OPENROUTER_API_KEY` in `website/.env` (gitignored). Rotate it if it ever leaks.
- Idempotent: `manifest.json` stores the prompt hash per image; a re-run only regenerates images
  whose prompt changed or whose file is missing. `--force` redoes everything, `--only=id,id` narrows.
- Sprites are asked for on a flat magenta background and chroma-keyed to transparency in the
  script, so any model works.
- Every prompt insists on original blocky characters and scenery; nothing is a likeness of an
  existing game character, texture or logo.
- Cost is printed per image (about $0.07 each at the time of writing).

## Landing pages

A landing page is data, not a new template. Its copy is one top-level key in `en.json` (one key per
page, so the translator sends each page as its own request), with this shape; every block is
optional except the meta, title and intro:

```jsonc
{
  "meta": { "title": "≤ 60 characters, search phrase first", "description": "≤ 160 characters" },
  "eyebrow": "short label above the title",
  "title": "the H1",
  "intro": "one or two sentences",
  "pills": ["brand ids"],
  "sections": [{ "title": "", "body": "", "points": [""], "pills": [""], "shot": "screenshot key" }],
  "steps": { "title": "", "items": [{ "title": "", "body": "" }] },
  "table": {
    "title": "",
    "columns": ["", "Minecraft Server Manager", "Other"],
    "rows": [{ "label": "", "values": ["", ""] }],
    "note": "",
  },
  "faq": { "title": "", "items": [{ "q": "", "a": "" }] },
  "related": ["other page keys"],
  "cta": { "title": "", "body": "" },
}
```

Hubs (`serversHub`, `guidesHub`, `compareHub`) add `cards: { "<pageKey>": "summary" }`. To add a
page: write its key in `en.json`, add `{ key, slug, sprite }` to its hub in `HUBS`, run the
translator. A guide that installs the panel also gets `installer: <step number>` there: that step then
shows the Linux installer's command to copy and links the install page. Comparison pages state only facts checked against the other project's own docs, carry
the date they were checked in `table.note`, and always say when the other panel is the better pick.

## Doc page descriptions

A doc's search description is the opening of its first paragraph (whole sentences, 70 to 160
characters). A doc whose opening makes a poor summary sets one explicitly, anywhere in the file:

```md
<!-- description: How much RAM a Minecraft server needs, by server type and player count. -->
```

GitHub does not render the comment, and the site strips it from the page.

## Adding a page, a locale, or a screenshot

- **Marketing page:** add `website/src/pages/[...locale]/<name>.astro` (copy an existing one), the
  route in `website/src/lib/routes.js` (`header: true` to show it in the top bar), its copy under
  `meta.<name>` and `nav.<name>` in `en.json`. Its social card is generated from the meta.
- **Locale:** one line in `website/src/i18n/locales.js` (`code`, native `label`, `dir`, optional
  BCP-47 `lang`, `wideNav: true` if its menu is too long for a small laptop's header). Then run the
  translator for it. Jersey 15 only covers Latin scripts: a language it can't write belongs in the
  `:lang()` list in `site.css` and the one in `starlight.css`, which set its headings in the body face.
- **Screenshot:** add it to `scripts/docs-screenshots/pictures.mjs`, [take it](#pictures-of-the-panel),
  and register it in `website/src/data/screenshots.js` with a caption key in `en.json`.
- **Illustration:** add an entry to `IMAGES` in `website/scripts/gen-images.js`, run it, reference
  the id through `art('<id>')`. After regenerating a hero panorama, run
  `node website/scripts/hero-extend.js` and copy the sky colour it prints into `--color-sky` in
  `site.css`, so the headers and the hero stay one blue.

## Hosting checklist (one-time)

1. Repository settings → Pages → Source: **GitHub Actions**.
2. Cloudflare DNS for `minecraft-server-manager.com`: the four GitHub Pages `A` records at the apex
   (185.199.108.153, .109.153, .110.153, .111.153; or a `CNAME` to `anefzaoui.github.io`, which
   Cloudflare flattens), and `www` as a `CNAME` to `anefzaoui.github.io`. Proxy off (DNS only) or
   SSL mode **Full (strict)**; anything else causes redirect loops.
3. Repository settings → Pages → Custom domain: enter `minecraft-server-manager.com` and save.
   A site deployed by a workflow ignores the `CNAME` file (GitHub's docs say so); the file stays as
   the record of the domain. Once the DNS check passes and the certificate is issued, enable
   **Enforce HTTPS**.
4. Merge to `main` (or run the workflow by hand): the `deploy` job publishes `website/dist`.

Custom domains are per repository, so other projects on the same account can have their own
domains pointing at the same `anefzaoui.github.io` host.

## Gotcha: the site is nested inside the app

Node resolves packages from the built site upward into the app's `node_modules`. A package the
app pins at a different major than Astro or Starlight use (today: `js-yaml`, app v5 vs v4) must be
bundled rather than externalised, see `NESTED_REPO_NO_EXTERNAL` in `website/astro.config.mjs`. A
build failure of the shape "module X does not provide an export named Y" during "generating static
routes" is this, and the fix is one more entry in that list.

## Pictures of the panel

One script takes every picture in `docs/images/` and `docs/screenshots/` again, so they can follow the
panel. From the repo root, with the panel's own packages installed:

```bash
npx -y -p playwright node scripts/docs-screenshots.mjs
```

It uses the Chrome or Edge you have. Without either, run `npx playwright install chromium` once.
Playwright comes from npx and is not a dependency of this repository.

| Option             | What it does                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `--only <text>`    | Only the pictures whose name contains this. Can be given more than once.                     |
| `--out <folder>`   | Puts them somewhere else, to look at them first.                                             |
| `--all`            | Also replaces pictures that look the same. Use it when only a label or a small icon changed. |
| `--list`           | Says which pictures there are.                                                               |
| `--keep`           | Leaves the sample panel running at the end, to look around in it.                            |
| `--browser <name>` | `msedge`, `chrome`, `chromium`, or the path of a browser.                                    |
| `--port <number>`  | The port of the sample panel (default 35648). The one after it is used too.                  |

How it works, in `scripts/docs-screenshots/`:

- `sample.js` and `seed.js` fill a throwaway data folder with made-up servers, players, backups, schedules,
  and history. The mods are looked up on Modrinth, so their names, versions, and icons are real.
- `docker.js` stands in for Docker, and `panel.js` starts the real panel next to it on a made-up machine.
  Nothing is started or stopped, and neither Docker nor Minecraft is needed.
- `pictures.mjs` is the list: which page, what to click first, and which files it becomes.

The panel's version is left out, so no picture is wrong after a release.

The pictures are saved with 256 colors, which makes them much smaller. The script takes `sharp` for that
from the website's packages. A picture that shows the same as the file already there leaves that file as it is.

A page that shows this computer's name, its addresses, or your home folder is refused, so none of that
gets into a picture. Look at the pictures before you commit them all the same.
