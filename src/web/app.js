'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { engine, create: createHandlebars } = require('express-handlebars');

const config = require('../config');
const settings = require('../services/settings');
const routes = require('./routes');
const { icon } = require('./icons');
const { avatarSrc } = require('../config/avatars');
const { eventLabel } = require('../events/labels');
const { choiceList } = require('../utils/choiceList');
const { nameParts } = require('../utils/nameParts');
const { marked } = require('marked');
const sanitizeHtml = require('sanitize-html');
const logger = require('../logger')('web');
const { captureError } = require('../instrument');
const { serializeError } = require('../utils/logSanitize');

function markdown(text) {
  if (!text) return '';
  return sanitizeHtml(marked.parse(String(text), { async: false }), {
    allowedTags: ['p', 'b', 'strong', 'i', 'em', 'code', 'pre', 'a', 'ul', 'ol', 'li', 'br', 'blockquote', 'h3', 'h4'],
    allowedAttributes: { a: ['href', 'rel', 'target'] },
    transformTags: { a: sanitizeHtml.simpleTransform('a', { rel: 'noopener', target: '_blank' }) },
  });
}

const STATUS_META = {
  running: { label: 'Running', color: 'grass', pulse: false },
  starting: { label: 'Starting', color: 'gold', pulse: true },
  stalled: { label: 'Stalled', color: 'redstone', pulse: false },
  unhealthy: { label: 'Unhealthy', color: 'gold', pulse: false },
  updating: { label: 'Updating', color: 'diamond', pulse: false },
  stopped: { label: 'Stopped', color: 'stone', pulse: false },
  // Stopped because nobody was on it; joining starts it again (services/wake.js).
  sleeping: { label: 'Sleeping', color: 'diamond', pulse: false },
  crashed: { label: 'Crashed', color: 'redstone', pulse: false },
  'over-quota': { label: 'Over Quota', color: 'redstone', pulse: false },
};
const STATUS_TEXT = {
  grass: 'text-ok',
  gold: 'text-warn',
  diamond: 'text-link',
  redstone: 'text-danger',
  stone: 'text-ink-faint',
};
// Full literal classes on purpose: Tailwind's scanner only generates utilities
// it can see verbatim in source. Assembling `bg-${color}-500` in a template
// produces a class the build never emits (bg-gold-500 was missing for exactly
// this reason, rendering the Starting/Unhealthy dot invisible).
const STATUS_DOT = {
  grass: 'bg-grass-500',
  gold: 'bg-gold-500',
  diamond: 'bg-diamond-500',
  redstone: 'bg-redstone-500',
  stone: 'bg-stone-500',
};

// The 8 icons bundled in public/icons/servers - original pixel-art SVGs drawn
// specifically for server identity (block/world motifs), deliberately distinct
// artwork from the profile-picture presets (config/avatars.js) even where the
// concept overlaps (diamond, chest, sword, potion, TNT). Icon names are free
// text in the schemas, so anything unknown falls back to grass instead of a
// broken image.
const BUNDLED_ICONS = new Set(['chest', 'creeper', 'diamond', 'grass', 'portal', 'potion', 'sword', 'tnt']);

function iconSrc(name) {
  if (typeof name === 'string' && name.startsWith('custom:')) {
    return `/api/icons/custom/${encodeURIComponent(name.slice('custom:'.length))}`;
  }
  return `/icons/servers/${BUNDLED_ICONS.has(name) ? name : 'grass'}.svg`;
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  if (!Number.isFinite(bytes)) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log2(Math.abs(bytes)) / 10), units.length - 1);
  const value = bytes / 2 ** (10 * i);
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

// Embedding JSON for the browser to JSON.parse. Two destinations with opposite
// escaping rules, so two helpers, each returning a SafeString: Handlebars
// emits a SafeString verbatim, so {{helper x}} and {{{helper x}}} render the
// same and the brace count can no longer break a page (issue #37).
//
// JSON.stringify does NOT escape <, >, & or the JS line separators
// U+2028/U+2029, so a string field containing "</script>" would break out of
// a tag (stored XSS). Both helpers turn those into \uXXXX first: still valid
// JSON and valid JS. Quotes stay as they are (JSON's string delimiters).
function jsonText(v) {
  return (JSON.stringify(v) ?? 'null').replace(
    /[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

// The engine's Handlebars instance (its types do not surface it, hence the cast).
const Handlebars = /** @type {typeof import('handlebars')} */ (createHandlebars().handlebars);
const { SafeString, Utils: HbsUtils } = Handlebars;

// (or a b c ...) / (and a b c ...) behave like JS `||` / `&&` over every
// argument: the first truthy (or falsy) value, else the last one. Handlebars
// passes its options hash as the final argument, which is dropped here. The old
// two-argument versions silently ignored a third value onward, so
// (or (eq s 'running') (eq s 'starting') (eq s 'unhealthy')) never saw 'unhealthy'.
/** @param {...unknown} args */
function orHelper(...args) {
  const values = args.slice(0, -1);
  return values.find(Boolean) ?? values[values.length - 1];
}

/** @param {...unknown} args */
function andHelper(...args) {
  const values = args.slice(0, -1);
  const firstFalsy = values.findIndex((v) => !v);
  return firstFalsy === -1 ? values[values.length - 1] : values[firstFalsy];
}

// {{jsonScript x}} inside <script> text (an application/json island or an
// inline object literal). The browser does NOT decode HTML entities there, so
// the JSON goes out untouched: `&quot;` would reach JSON.parse and throw.
function jsonScript(v) {
  return new SafeString(jsonText(v));
}

// {{jsonAttr x}} inside a quoted data-* attribute. The browser decodes
// entities before dataset.* is read, so quotes become &quot; here (a raw quote
// would end the attribute) and JSON.parse still sees clean JSON.
function jsonAttr(v) {
  return new SafeString(HbsUtils.escapeExpression(jsonText(v)));
}

function createApp() {
  const app = express();

  // Package version and repository page, exposed to every template (footer) so
  // they never go stale. The repository URL is npm's "git+https://….git" form.
  const pkg = require('../../package.json');
  app.locals.appVersion = pkg.version;
  app.locals.repoUrl = String(pkg.repository?.url || '')
    .replace(/^git\+/, '')
    .replace(/\.git$/, '');

  // Behind a TLS-terminating reverse proxy, trust the configured hops so req.ip
  // (login rate-limiting) and secure-cookie 'auto' see the real client + scheme.
  if (config.trustProxy !== false) app.set('trust proxy', config.trustProxy);

  app.use(require('./middleware/securityHeaders').securityHeaders);

  // Gzip/deflate text responses (HTML, JS, CSS, JSON). Already-compressed bodies
  // (PNG icons, zip/jar downloads, backups) are skipped by the default
  // compressible-type filter; the map proxy is skipped explicitly because it
  // streams BlueMap's own (often pre-encoded) responses through unchanged.
  const compression = require('compression');
  app.use(
    compression({
      // originalUrl: by the time this runs, a router has cut its own prefix off req.path.
      filter: (req, res) => (/^\/(map-view|live-map)\//.test(req.originalUrl) ? false : compression.filter(req, res)),
    })
  );

  app.engine(
    'hbs',
    engine({
      extname: '.hbs',
      defaultLayout: 'main',
      layoutsDir: path.join(config.root, 'views', 'layouts'),
      partialsDir: path.join(config.root, 'views', 'partials'),
      // Without this, text of several lines inside a partial (<pre>, <textarea>) gets
      // the partial's own indentation in front of every line.
      compilerOptions: { preventIndent: true },
      helpers: {
        icon,
        markdown,
        eventLabel,
        choiceList,
        // A long name with the places where its line may end; put it in a `wrap-break-word` element.
        breakable: (name) => new SafeString(nameParts(name).map(HbsUtils.escapeExpression).join('<wbr>')),
        eq: (a, b) => a === b,
        startsWith: (s, p) => typeof s === 'string' && s.startsWith(p),
        ne: (a, b) => a !== b,
        gt: (a, b) => a > b,
        and: andHelper,
        or: orHelper,
        not: (a) => !a,
        jsonScript,
        jsonAttr,
        urlq: (s) => encodeURIComponent(s ?? ''),
        iconSrc,
        avatarSrc,
        bytes: formatBytes,
        pct: (used, total) => (total ? Math.min(100, Math.round((used / total) * 100)) : 0),
        statusLabel: (s) => (STATUS_META[s] || STATUS_META.stopped).label,
        statusDot: (s) => STATUS_DOT[(STATUS_META[s] || STATUS_META.stopped).color],
        statusPulse: (s) => (STATUS_META[s] || STATUS_META.stopped).pulse,
        // Status *text* goes through the theme-aware semantic tokens (the raw
        // 400-step palette classes fail contrast on the light canvas).
        statusText: (s) => STATUS_TEXT[(STATUS_META[s] || STATUS_META.stopped).color],
        // Quota bar color by usage percentage against the configured thresholds.
        meterColor: (used, total) => {
          if (!total) return 'bg-diamond-400';
          const d = settings.getDefaults();
          const p = (used / total) * 100;
          if (p >= d.quotaCriticalPct) return 'bg-redstone-500';
          if (p >= d.quotaWarnPct) return 'bg-gold-400';
          return 'bg-grass-500';
        },
        capitalize: (s) => (typeof s === 'string' && s ? s[0].toUpperCase() + s.slice(1) : s),
        short: (s, n) => (typeof s === 'string' ? s.replace(/^sha256:/, '').slice(0, Number(n) || 12) : s),
        initial: (s) => (typeof s === 'string' && s ? s[0].toUpperCase() : '?'),
        default: (v, fallback) => (v === undefined || v === null || v === '' ? fallback : v),
        concat: (...args) => args.slice(0, -1).join(''),
        // Character references avoid Handlebars adding the partial's indentation
        // after every literal newline inside a <textarea> value.
        // Renders inside a <textarea> via triple-stash, so escape each line
        // ourselves: a stored value containing "</textarea><script>" must stay text.
        joinLines: (values) =>
          Array.isArray(values)
            ? values
                .map((v) =>
                  String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
                )
                .join('&#10;')
            : '',
        inc: (v) => Number(v) + 1,
        mul: (a, b) => Number(a) * Number(b),
        plural: (n, one, many) => (Number(n) === 1 ? one : many),
        platformName: (p) =>
          ({ modrinth: 'Modrinth', curseforge: 'CurseForge', gtnh: 'GT New Horizons', ftb: 'FTB' })[p] || p,
        // Handlebars {{#if}} treats 0 as falsy, which silently drops min="0"
        // attributes and zero defaults - this helper exists for those tests.
        isDefined: (v) => v !== undefined && v !== null && v !== '',
      },
    })
  );
  app.set('view engine', 'hbs');
  app.set('views', path.join(config.root, 'views'));

  // Default: force a revalidation round-trip (still 304s when nothing changed -
  // this isn't `no-store`) so a new deploy of an HTML page or an API change is
  // visible on the very next request, no matter what a browser or reverse proxy
  // (Pangolin, NGINX, Traefik…) would otherwise decide on its own. express.static
  // below overrides this for the asset classes it serves.
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    next();
  });
  // Static assets opt out of the blanket revalidation:
  //  - fonts + the pixel-art icon sets (icons/mc-items alone is ~1500 PNGs /
  //    9.5 MB) are content-stable - their bytes never change without a new
  //    filename - so cache them hard and skip the conditional-GET storm those
  //    directories otherwise trigger on every page load.
  //  - app-owned css/js still only gets a 1-hour max-age (not `immutable`), so a
  //    deploy is picked up within the hour even before the hashed-bundle step.
  const ONE_YEAR = 31536000;

  // Serve the minified esbuild bundles from public/dist/js in place of the raw
  // /js/**.js source when a build exists (see scripts/build-js.js). No build
  // (fresh `pnpm start`, or `pnpm dev`) -> this falls straight through to the
  // raw source below, so nothing breaks without a build step.
  const DIST_JS_DIR = path.join(config.root, 'public', 'dist', 'js');
  const hasJsBundle = fs.existsSync(DIST_JS_DIR);
  if (hasJsBundle) {
    app.use('/js', (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      let rel;
      try {
        rel = decodeURIComponent(req.path.replace(/^\/+/, ''));
      } catch {
        return next(); // malformed %-escape: not a bundle path, let static 404 it
      }
      if (!rel.endsWith('.js') || rel.includes('..') || rel.includes('\0')) return next();
      const built = path.join(DIST_JS_DIR, rel);
      if (!built.startsWith(DIST_JS_DIR + path.sep)) return next();
      fs.access(built, fs.constants.R_OK, (err) => {
        if (err) return next();
        res.type('application/javascript');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.sendFile(built);
      });
    });
  }

  // Static assets opt out of the blanket revalidation:
  //  - fonts + the pixel-art icon sets (icons/mc-items alone is ~1500 PNGs /
  //    9.5 MB) are content-stable - their bytes never change without a new
  //    filename - so cache them hard and skip the conditional-GET storm those
  //    directories otherwise trigger on every page load.
  //  - app-owned css/js still only gets a 1-hour max-age (not `immutable`), so a
  //    deploy is picked up within the hour even before the hashed-bundle step.
  app.use(
    express.static(path.join(config.root, 'public'), {
      maxAge: '1h',
      setHeaders(res, filePath) {
        if (/[\\/](fonts|icons)[\\/]/.test(filePath)) {
          res.setHeader('Cache-Control', `public, max-age=${ONE_YEAR}, immutable`);
        }
        // The panel's own pages at a map's address are closed off like the map, and
        // a browser asks for a font as if from another website.
        if (/[\\/]fonts[\\/]/.test(filePath)) res.setHeader('Access-Control-Allow-Origin', '*');
      },
    })
  );
  // Browsers ask for it by themselves, signed in or not. The icon is an SVG.
  app.get('/favicon.ico', (req, res) => res.redirect(301, '/favicon.svg'));
  // Explicit body-size cap. 256 kb comfortably covers every JSON/form payload
  // the panel sends; upload paths use multer, not these. Text-file editor routes
  // use their own parser so the global parser does not reject their larger body.
  app.use(express.urlencoded({ extended: true, limit: '256kb' }));
  const jsonParser = express.json({ limit: '256kb' });
  app.use((req, res, next) => {
    if (
      (req.method === 'POST' && /\/files\/(write|selection\/\w+)$/.test(req.path)) ||
      (req.method === 'PUT' && /\/configs\/file$/.test(req.path))
    )
      return next();
    jsonParser(req, res, next);
  });

  // Access log: one line per request on `res` finish (static assets + /healthz
  // skipped). Placed after trust-proxy so req.ip is right, and it reads req.user
  // set later by requireAuth by the time 'finish' fires.
  app.use(require('./middleware/requestLog'));

  // Unauthenticated liveness/readiness probe for uptime monitors and
  // orchestrators. Exposes nothing - just whether the process is up and the
  // database is answering (the version string is deliberately not published
  // here; it's available to any signed-in user in the footer).
  app.get('/healthz', (req, res) => {
    try {
      require('../db').get('SELECT 1');
      res.json({ ok: true });
    } catch (err) {
      logger.warn('The health check could not reach the database.', {
        err: serializeError(err, { includeStack: false }),
      });
      res.status(503).json({ ok: false, error: 'database unavailable' });
    }
  });

  // Public API: Bearer-token auth, never a cookie. Mounted BEFORE the session, so
  // a signed-in browser's cookie can't count for anything here, and before
  // originGuard: that guard protects cookie sessions and would refuse a script's
  // POST under COOKIE_SAMESITE=none. Also before `app.use('/api', apiLimiter)`:
  // the router brings its own per-IP and per-token limiters. Keep this order.
  app.use('/api/v1', require('./routes/apiV1'));
  // Public map links: opt-in per server. BEFORE the session on purpose, so a
  // visitor never gets a cookie and nobody's sign-in is read or renewed by it.
  app.use('/live-map', require('./routes/publicMap'));
  // The signed-in map's own frame, which has no cookie: its address stands for the session.
  app.use('/map-view', require('./routes/mapView'));

  const session = require('express-session');
  const { SqliteSessionStore } = require('./sessionStore');
  const { requireAuth, originGuard, requireWrite } = require('./middleware/auth');
  const sessionMiddleware = session({
    store: new SqliteSessionStore(),
    secret: config.sessionSecret,
    name: 'msm.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      // 'lax' by default (see config.resolveCookieSameSite) - 'strict' withholds
      // the cookie on cross-site top-level navigations, which reads as "remember
      // me is broken". Override with COOKIE_SAMESITE.
      sameSite: config.cookieSameSite,
      maxAge: 7 * 24 * 3600 * 1000,
      // Default false (plain-HTTP localhost/LAN). Set COOKIE_SECURE=true (or 'auto'
      // with TRUST_PROXY set) when serving over HTTPS behind a TLS proxy.
      secure: config.cookieSecure,
    },
  });
  app.use(sessionMiddleware);
  app.set('sessionMiddleware', sessionMiddleware);
  app.use(originGuard);

  const { apiLimiter, authLimiter } = require('./middleware/rateLimit');
  app.use(['/login', '/login/2fa', '/setup'], authLimiter);
  app.use(require('./routes/auth'));
  app.use('/status', require('./routes/status')); // public, read-only, opt-in per server
  // Cap /api request volume before any auth/DB work runs on a flood.
  app.use('/api', apiLimiter);
  app.use(requireAuth);
  // Locally cached mod icons (library.cacheIcon writes them so the UI never
  // hotlinks registry CDNs). listContent has always emitted /library/icons/…
  // URLs - this static mount is what actually serves them. Read-only,
  // authenticated, and scoped to the icons subtree only (never the whole
  // library, which holds the jar pool).
  // The sandbox CSP + nosniff matter here: registry icon URLs can end in .svg,
  // and an SVG served same-origin without a sandbox could carry script chosen
  // by a mod author. Same headers the uploaded-image routes use.
  app.use(
    '/library/icons',
    express.static(path.join(config.dataDir, 'library', 'icons'), {
      index: false,
      setHeaders(res) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res.setHeader('X-Content-Type-Options', 'nosniff');
      },
    })
  );
  // Account security (2FA) is self-service for every role, including viewer -
  // mounted ahead of the viewer-read-only gate below since protecting your own
  // account isn't a server-management action.
  app.use('/api/account', require('./routes/account'));
  // Read-only roles (viewer) may never perform state changes. Admin-only areas
  // (users, storage, API keys, global files) add their own requireRole on top.
  app.use(requireWrite);

  app.use('/api/analytics', require('./routes/analyticsGlobal'));
  app.use('/api', require('./routes/api'));
  app.use('/api/tasks', require('./routes/tasks'));
  app.use('/api/solver', require('./routes/solver'));
  app.use('/api/docker-import', require('./routes/dockerImport'));
  app.use('/map', require('./routes/mapProxy'));
  app.use(routes);

  // 404 + error pages (kept friendly; detailed errors go to the server log only)
  app.use((req, res) =>
    res.status(404).render('error', { title: 'Not found', code: 404, message: 'That page does not exist.' })
  );

  app.use((err, req, res, next) => {
    // Honor a well-formed HTTP status when the error carries one (e.g.
    // body-parser's 413 PayloadTooLargeError, a 400 from a malformed JSON body) -
    // those are client errors, not a panel fault, and shouldn't read as a 500.
    const code = Number(err.status || err.statusCode) || 500;
    if (code >= 500) {
      logger.error('Unhandled error in the web layer.', {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: code,
        userId: req.user ? req.user.id : undefined,
        requestId: req.requestId,
        err: serializeError(err),
      });
      captureError(err, { scope: 'web-html', path: req.path });
    }
    // A route that already started streaming (archive pipe, res.download) can
    // fault after headers are sent; sending again throws ERR_HTTP_HEADERS_SENT
    // inside this handler. Hand off to Express's finalizer instead.
    if (res.headersSent) return next(err);
    if (req.path.startsWith('/api/') || req.xhr) {
      return res.status(code).json({ ok: false, error: code === 413 ? 'Request body too large.' : 'Request failed' });
    }
    res.status(code).render('error', {
      title: code >= 500 ? 'Something broke' : 'Request rejected',
      code,
      message:
        code >= 500
          ? 'The panel hit an unexpected error. Check the panel logs for details.'
          : 'That request was rejected. Check what you sent and try again.',
    });
  });

  return app;
}

module.exports = { createApp, jsonScript, jsonAttr, orHelper, andHelper };
