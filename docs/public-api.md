# Public API

[← Back to docs index](README.md)

A small HTTP API for fetching server status from outside the panel: a
status dashboard, an uptime monitor, a Discord bot, a home-automation rule. It is
served by the panel itself and returns the same live data the panel's own pages
show (from the in-memory cache), so polling it never touches Docker.

A key only reads, unless an admin lets it start, stop, and restart servers picked for it. See
[Starting, stopping, and restarting](#starting-stopping-and-restarting) at the end of this page.

It is **off until an admin uses it** and **admin-gated**. Nothing is exposed
until a token exists.

## Enabling it

**Settings → Public API → New Key**. Give it a name, choose what it can see (all
servers, or a specific subset), and optionally an expiry date. The full key (a
Bearer token) is shown **once**, in a dialog; copy it now, because only a short prefix
is kept afterwards, for identification in the list.

![Public API settings](images/settings-public-api.png)

Creating the first key turns the API on automatically (the **Let Outside Apps
Connect** switch is a pause control: turn it off to stop serving without
cancelling any keys). Cancel a key from the same table at any time; clients using it lose
access immediately.

Tokens are stored as a SHA-256 hash (never in plaintext), survive a panel
restart, and outlive the servers they are scoped to (a deleted server simply
drops out of that token's results).

## Authenticating

Send the token as a Bearer credential:

```
Authorization: Bearer msm_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

There are no cookies and **no CORS**: this is for server-to-server and CLI
callers, not browser apps on another origin. If the panel is behind a reverse
proxy, make sure the proxy forwards the `Authorization` header.

Failures return `401` with `{ "ok": false, "error": "..." }`. Anything other than `GET`
(or `HEAD`) returns `405`, except on the three addresses that start, stop, and restart a server. Unknown paths return `404`. When the API is disabled, every route
returns `404`.

## Rate limit

Each token gets its own budget, `RATE_LIMIT_PUBLIC_API_PER_MIN` (default `120`
requests/minute; `0` disables the limiter). Over the limit returns `429`. Every request,
before its token is even checked, also counts toward a per-client-IP cap of five times that
number, so probing with missing, malformed, revoked, or expired tokens cannot bypass the budget
by rotating them.

## Caching

Every successful (`200`) response carries `Cache-Control: private, max-age=5` and
`Vary: Authorization`, and an `ETag`. The data only refreshes every few seconds, so a
client or dashboard can reuse a response for five seconds, or send `If-None-Match` and
get a cheap `304`. Errors (`400`, `401`, `404`, `429`) are never cacheable. Polling more
often than every five seconds gains nothing and spends your rate limit.

## Endpoints

### `GET /api/v1/servers`

Every server the token is scoped to.

```json
{
  "ok": true,
  "total": 1,
  "online": 1,
  "sleeping": 0,
  "servers": [
    {
      "id": "srv_ab12cd34",
      "name": "SMP",
      "type": "PAPER",
      "state": "running",
      "joinWakes": false,
      "cpuPct": 18.4,
      "memoryMb": 2048,
      "memoryLimitMb": 4096,
      "uptimeSeconds": 11722,
      "players": { "online": 3, "max": 20 }
    }
  ]
}
```

### `GET /api/v1/servers/:id`

One server, same object under a `server` key. Returns `404` for an unknown id
**and** for a server the token is not scoped to (no existence oracle), and `400`
for a malformed id.

### `GET /api/v1/servers/:id/players`

Who is online right now, plus recent play sessions (newest first).
`?limit=` sets how many sessions come back (1 to 200, default 50).

```json
{
  "ok": true,
  "online": 2,
  "max": 20,
  "names": ["Alex", "Steve"],
  "sessions": [{ "player": "Steve", "startedAt": "2026-03-02T10:00:00.000Z", "endedAt": null, "open": true }]
}
```

`online`, `max`, and `names` are `null` until the server has reported a player
list. Only player names are exposed, never UUIDs or IP addresses. Every key can read them for the
servers it covers, including keys made before this route existed.

### `GET /api/v1/servers/:id/backups`

Backup history, newest first, with `id`, `filename`, `sizeBytes`, `reason`
(`manual`, `scheduled`, `pre-update`, or `pre-restore`), `note`, and `createdAt` (UTC).
`?limit=` works the same as above. File paths and checksums are not exposed.

Both routes return `404` for an unknown id **and** for a server the token is not
scoped to, and `400` for a malformed id or limit.

### `GET /api/v1/metrics`

The same live data in Prometheus text format, for Grafana, Uptime Kuma, and
other scrapers. It uses the same token, scope filter, and rate limit as the JSON
routes, and it never touches Docker. A reading the server has not reported (for
example TPS on a server type that does not expose it) is left out rather than
reported as zero.

| Metric                          | Meaning                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `msm_servers`                   | How many servers are visible to this token.                                   |
| `msm_server_up`                 | `1` when the server is running or [asleep](#sleeping-servers), otherwise `0`. |
| `msm_server_sleeping`           | `1` when the server is asleep, otherwise `0`.                                 |
| `msm_server_cpu_percent`        | Recent CPU use as a percent of one core.                                      |
| `msm_server_memory_bytes`       | Memory in use.                                                                |
| `msm_server_memory_limit_bytes` | Configured container memory limit.                                            |
| `msm_server_uptime_seconds`     | Seconds since the container started.                                          |
| `msm_server_players_online`     | Players currently online.                                                     |
| `msm_server_players_max`        | Player slots.                                                                 |
| `msm_server_tps`                | Ticks per second over the last minute, where reported.                        |
| `msm_server_mspt`               | Mean milliseconds per tick, where reported.                                   |

Per-server metrics carry `server_id` and `name` labels. A Prometheus scrape job:

```yaml
scrape_configs:
  - job_name: minecraft
    metrics_path: /api/v1/metrics
    authorization:
      credentials: msm_your_token_here
    static_configs:
      - targets: ['panel.example.com']
```

## Response fields

| Field           | Meaning                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| `total`         | How many servers are visible to this token (after its scope filter).                                         |
| `online`        | How many of those are in state: `running`.                                                                   |
| `sleeping`      | How many of those are in state: `sleeping`.                                                                  |
| `id`            | Stable server id (`srv_...`).                                                                                |
| `name`          | Display name.                                                                                                |
| `type`          | itzg server type (`PAPER`, `FABRIC`, `AUTO_CURSEFORGE`, ...).                                                |
| `state`         | `running`, `starting`, `sleeping`, `stopped`, or `crashed`: a stable summary of the panel's internal status. |
| `joinWakes`     | Whether a player who joins now starts this server. See [Sleeping servers](#sleeping-servers).                |
| `cpuPct`        | Recent CPU %, or `null` when the server is not running.                                                      |
| `memoryMb`      | Resident memory in MB, or `null`.                                                                            |
| `memoryLimitMb` | Configured container memory limit in MB, or `null`.                                                          |
| `uptimeSeconds` | Seconds since the container started, or `null`.                                                              |
| `players`       | `{ online, max }`, or `null` until the server reports a player list.                                         |

## Example

```sh
curl -s https://panel.example.com/api/v1/servers \
  -H "Authorization: Bearer $MSM_TOKEN" | jq
```

## Starting, stopping, and restarting

There are two kinds of key:

| Kind                               | What it can do                                             | Which servers                                                  |
| ---------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------- |
| **Read Only** (the default)        | Everything above on this page. It changes nothing.         | Every server, including ones you create later, or a chosen few |
| **Read, Start, Stop, and Restart** | The same, plus the three requests below, and nothing more. | Only the servers you picked for it, never a new one by itself  |

Keys made before this existed stay read-only. Only an admin can make a key that starts and stops
servers, or change what a key may do: **Settings → Public API → New Key**, or **Change** next to a
key. The key itself stays the same when you change it, so the app that uses it needs no update.

Whoever holds such a key can take those servers down. Give each app its own key, pick only the
servers it needs, set an end date if you can, and cancel the key when you no longer use it.

### `POST /api/v1/servers/:id/start`

### `POST /api/v1/servers/:id/stop`

### `POST /api/v1/servers/:id/restart`

They do exactly what the buttons in the panel do. No body is needed.

```sh
curl -X POST https://panel.example.com/api/v1/servers/srv_ab12cd34/restart \
  -H "Authorization: Bearer msm_your_key_here"
```

The answer comes when the action has finished, with the server in the same form as
`GET /api/v1/servers/:id`. A stop waits for the world to save, which can take a minute or more on a
big server, so give your client a generous timeout. If it gives up earlier, the action still
finishes; ask for the status to see how it went.

```json
{ "ok": true, "server": { "id": "srv_ab12cd34", "name": "SMP", "state": "starting" } }
```

(Shortened here.) After a start or restart the state is `starting` until players can join. To wait
for it:

```sh
until curl -s https://panel.example.com/api/v1/servers/srv_ab12cd34 \
  -H "Authorization: Bearer msm_your_key_here" | grep -q '"state":"running"'; do sleep 10; done
```

| Answer | Meaning                                                                                                              |
| ------ | -------------------------------------------------------------------------------------------------------------------- |
| `200`  | Done. Starting a server that already runs, or stopping a stopped one, is also a `200`.                               |
| `401`  | The key is missing, wrong, cancelled, or expired.                                                                    |
| `403`  | The key covers this server but can only read.                                                                        |
| `404`  | There is no such server, **or** the key does not cover it. The answer is the same on purpose.                        |
| `409`  | Something else is running on this server, like a backup or another restart (`"code": "BUSY"`), or its port is taken. |
| `429`  | Too many requests. The `Retry-After` header says how many seconds to wait.                                           |
| `502`  | The action failed. The server's history and the panel's log say why.                                                 |

These requests have their own, lower limit: 10 a minute for each key
(`RATE_LIMIT_OUTSIDE_POWER_PER_MIN`; `0` turns it off). Refused requests count too. They also count
toward the key's normal limit.

Every request that is let through is written to the server's history before anything happens, with
the key's name as the one who did it, and so is a failure. Pausing the API with the
**Let Outside Apps Connect** switch stops these requests as well.

## Sleeping servers

A server with [Sleep When Empty](servers.md#sleeping-servers) reports the state `sleeping` while it waits for a player. That is neither `stopped` nor a crash: nobody is playing, and it starts when somebody joins.

- `sleeping` next to `online` in `GET /api/v1/servers` counts these servers.
- `joinWakes` on each server is `true` while a join would start it. It is `false` for a server in any other state, and for a sleeping one that joining doesn't wake for now, because it was woken several times and nobody played.
- `msm_server_up` stays `1` for a sleeping server, so an alert on it doesn't go off. `msm_server_sleeping` is `1` for it.
- A key that may start and stop servers can wake it with `start` or `restart`. `stop` switches it off, so joining no longer starts it.
