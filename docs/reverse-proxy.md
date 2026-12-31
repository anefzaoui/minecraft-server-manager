# Reverse proxy

<!-- description: Put the panel behind Caddy, NGINX or Traefik with HTTPS, and what works for Minecraft's own traffic. -->

[← Back to docs index](README.md)

A reverse proxy puts the panel on an address of its own, like `https://mc.example.com`, with HTTPS. This page has a working setup for Caddy, NGINX and Traefik, and explains what does and doesn't work for the game itself.

## Before you start

- **Use a subdomain.** The panel needs the whole address, like `mc.example.com`. A path, like `example.com/minecraft`, doesn't work: pages and scripts load from the top of the address.
- **Keep the panel's own port closed.** With the proxy on the same machine, start the panel with `PANEL_HOST=127.0.0.1` (in Docker, publish `127.0.0.1:25564:25564`). Then only ports 80 and 443 are open to the internet.
- **Tell the panel about the proxy.** Set these two in the panel's `.env` file (or its container's environment) and restart it:

```bash
TRUST_PROXY=1
COOKIE_SECURE=auto
```

`TRUST_PROXY=1` means one proxy stands in front of the panel. It lets the panel see each visitor's real address, which the sign-in limits need. If there are two, for example Cloudflare in front of NGINX, set `2`. Don't set it without a proxy: visitors could then make up their address.

If the proxy runs in a container itself, `127.0.0.1` in the examples below is that container, not the panel. Put both in one Docker network and use the panel's container name instead: `http://minecraft-server-manager:25564` with the panel's own Compose file.

## Caddy

Caddy gets the certificate by itself, and the console works without extra settings.

```text
mc.example.com {
    reverse_proxy 127.0.0.1:25564
}
```

## NGINX

NGINX needs three things it doesn't do by itself: pass on the live connection the console uses, accept large uploads (it stops at 1 MB otherwise), and pass on the address people typed.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name mc.example.com;
    ssl_certificate     /etc/letsencrypt/live/mc.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mc.example.com/privkey.pem;

    client_max_body_size 8g;

    location / {
        proxy_pass http://127.0.0.1:25564;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_request_buffering off;
        proxy_read_timeout 1h;
    }
}
```

The `map` block goes outside `server`. In Nginx Proxy Manager, turn on **Websockets Support** and put `client_max_body_size 8g;` in the **Advanced** tab.

## Traefik

The router and service, as a file. With Docker labels, the same names apply.

```yaml
http:
  routers:
    panel:
      rule: Host(`mc.example.com`)
      entryPoints: [websecure]
      service: panel
      tls:
        certResolver: letsencrypt
  services:
    panel:
      loadBalancer:
        servers:
          - url: http://127.0.0.1:25564
```

Traefik cuts off an upload that takes longer than 60 seconds. Lift that in its static configuration, or large worlds and modpacks fail halfway:

```yaml
entryPoints:
  websecure:
    address: ':443'
    transport:
      respondingTimeouts:
        readTimeout: 0
```

## Minecraft's own traffic

Players don't connect over HTTP, so the setups above do nothing for the game. A server on `mc.example.com` is reached in one of these ways:

- **Open the server's port.** This is what most people need: forward the port shown on the server's **Overview** to this machine, and give players `mc.example.com`, with `:25566` at the end if it isn't the usual 25565. The name can be the same as the panel's.
- **Hide the port number with an SRV record.** At your DNS provider, add an `SRV` record named `_minecraft._tcp.survival.example.com` that points to `mc.example.com` and the server's port. Players then type only `survival.example.com`. This is the way to have several servers with a name each and no port to remember.
- **A TCP proxy**, when the game has to go through another machine, such as a small rented server in front of your home connection. NGINX does it with `stream`, outside its `http` block:

```nginx
stream {
    server {
        listen 25565;
        proxy_pass 10.0.0.2:25565;
    }
}
```

Behind a TCP proxy, the server sees every player with the proxy's address, so bans by IP hit everybody. Paper can learn the real addresses through the PROXY protocol: add `proxy_protocol on;` next to `proxy_pass`, and set `proxies.proxy-protocol` to `true` in `config/paper-global.yml`. From then on that server only accepts players who come through the proxy.

Cloudflare's normal (orange cloud) proxy doesn't carry Minecraft. Set the name players use to **DNS only**.

Voice chat uses UDP, and Bedrock players use TCP and UDP on a port of their own. Each needs its own forwarding: [Bedrock players](bedrock-players.md), [extra ports](servers.md#extra-ports).

## When something doesn't work

- **The console stays empty or keeps reconnecting:** the proxy doesn't pass on WebSocket connections. See the `Upgrade` lines for NGINX.
- **Signing in or saving is refused:** the proxy changes the `Host` header. Pass on the address people typed, port included.
- **An upload stops with an error 413, or after a minute:** the proxy's own limit. See `client_max_body_size` for NGINX and `readTimeout` for Traefik.
- **Everybody is locked out after a few wrong passwords from one person:** `TRUST_PROXY` isn't set, so all visitors look like one address.

- **An app that uses the [public API](public-api.md) always gets a 401:** the proxy doesn't pass on the `Authorization` header, or asks for a sign-in of its own.

Related: [getting started](getting-started.md), [users & roles](users-and-roles.md), [invites & status page](invites-and-status-page.md).
