# YALS NR — Yet Another Looking Glass

YALS NR is a self-hosted, distributed **network looking glass**. A central
**server** manages many **agents**; each agent runs network‑diagnostic commands
(ping, mtr, tcping, iperf3, …) on its own host and streams the output back to the
server in real time. End users pick a node and a command from a web UI;
administrators manage nodes and commands from a control panel.

- **Server** — one HTTP(S) port that serves the web UI, a REST API, the
  built-in monitoring pages (agent status + latency probes), and the gRPC service
  that agents connect to.
- **Agent** — connects out to the server over gRPC/TLS, authenticates with a
  UUID + token, receives its allowed command set, and executes commands on demand.
- **Frontend** — React + Vite + TypeScript + Tailwind CSS, built into static
  assets the server serves. Supported browsers: Chrome/Edge 111+, Firefox 128+,
  Safari 16.4+ (iOS 16.4+).
- **Storage** — embedded SQLite (pure‑Go, no CGO) for agents and runtime settings.

---

## Table of contents

- [Architecture](#architecture)
- [Project layout](#project-layout)
- [Prerequisites](#prerequisites)
- [Quick start (full flow)](#quick-start-full-flow)
- [Build from source](#build-from-source)
- [Server configuration](#server-configuration)
- [Running the server](#running-the-server)
- [Registering and running an agent](#registering-and-running-an-agent)
- [Using the looking glass](#using-the-looking-glass)
- [Command templates and plugins](#command-templates-and-plugins)
- [One-line install (systemd)](#one-line-install-systemd)
- [HTTP API reference](#http-api-reference)
- [Monitoring (status + probes)](#monitoring-status--probes)
- [Security notes](#security-notes)

---

## Architecture

```
                            ┌──────────────────────────────────┐
  Browser (end user)  ─────▶│  YALS Server (HTTP/S, e.g. :8080) │
  Browser (admin)     ─────▶│   • Looking Glass UI      /        │
                            │   • Control panel         /control │
                            │   • REST API              /api/*    │
                            │   • Status / Probes       /status  │
                            │   • gRPC (agent channel)           │◀─ gRPC/TLS ─ Agent #1
                            │   • SQLite (agents, settings)      │◀─ gRPC/TLS ─ Agent #2
                            └──────────────────────────────────┘◀─ gRPC/TLS ─ Agent #N
```

The server multiplexes HTTP and gRPC on a **single TLS port**: HTTP/2 requests
with `Content-Type: application/grpc` are routed to the gRPC service; everything
else goes to the web UI / REST API. Agents dial the server (the server never
dials agents), so agents work behind NAT without inbound ports.

Command execution flow:

```
end user ──POST /api/exec──▶ server ──gRPC stream──▶ agent ──runs command──┐
   ▲                                                                       │
   └──────────────── SSE stream (live output) ◀── server ◀── gRPC stream ◀─┘
```

---

## Project layout

```
cmd/server/        Server entrypoint (main.go)
cmd/agent/         Agent entrypoint (main.go)
internal/agent/    Agent manager, gRPC connection, command execution,
                     system-metrics collection, latency probing
internal/handler/  HTTP handlers, REST API, control panel, monitoring APIs
internal/plugin/   Plugin framework + built-in agent plugins
                     (mtr, tcping, udping, speedtest, geekbench6)
internal/probe/    targets.yaml schema, loading and hot-reload
internal/store/    SQLite persistence (agents, settings, metrics, probe results)
internal/config/   Config structs and loaders
internal/tls/      Built-in certificate
internal/proto/    Hand-written gRPC service (JSON codec)
frontend/          React + Vite + TypeScript web UI (builds into ../web)
install_server.sh  Build-from-source installer/updater for the server (systemd)
install_agent.sh   Build-from-source installer/updater for the agent (systemd)
config.yaml        Sample server configuration
```

---

## Prerequisites

To build from source you need:

- **Go 1.25+** (the module targets `go 1.25.6`)
- **Node.js 22.18+ (22 or 24 LTS) and npm** (to build the frontend — server only)
- **git**

The produced binaries are statically linked (`CGO_ENABLED=0`, pure‑Go SQLite),
so the runtime hosts need nothing extra. Production deployment uses **systemd**.

---

## Quick start (full flow)

This takes you from an empty machine to a working looking glass with one node.

1. **Build the server** (frontend + binary) and the **agent** — see
   [Build from source](#build-from-source).
2. **Create `config.yaml`** with a control‑panel password — see
   [Server configuration](#server-configuration).
3. **Start the server**:
   ```bash
   ./yals_server -c config.yaml -w ./web
   ```
4. **Open the control panel** at `http(s)://<server>:<port>/control` and log in
   with the password from `config.yaml`.
5. **Create an agent** in the control panel (name, group, commands). On save you
   get a **UUID** and **Token**, plus a ready‑to‑paste agent command.
6. **Start the agent** on the node host with the command shown in the control
   panel:
   ```bash
   ./yals_agent -s <server-host> -p <port> -u <uuid> -t <token>
   # add -plaintext when the server runs with tls: false and is reached directly
   ```
7. The node turns **online** on the looking glass at `http(s)://<server>:<port>/`.
8. **Run a command**: pick the node, pick a command (e.g. `ping`), enter a target
   IP/domain, and click **Run** to stream live output.

> **TLS.** With `tls: true` the server serves your own certificate
> (`cert_path` / `key_path`, e.g. from Let's Encrypt; renewals are picked up
> without a restart) and agents verify it like a browser does. With `tls: false`
> (the default) it speaks plain HTTP + h2c, meant to sit behind a reverse proxy
> that terminates TLS — see [Reverse proxy](#reverse-proxy-public-deployment).

---

## Build from source

### Frontend (server only)

```bash
cd frontend
npm ci
npm run build          # type-checks, then outputs static assets to ../web
cd ..
```

### Server binary

```bash
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o yals_server ./cmd/server
```

### Agent binary

```bash
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o yals_agent ./cmd/agent
```

Check versions and bundled plugins:

```bash
./yals_server -version
./yals_agent  -version
```

---

## Server configuration

The server reads a YAML file (default `config.yaml`). Sample:

```yaml
server:
  host: "0.0.0.0"
  port: 8080
  password: "your_password"          # control-panel login password
  log_level: "info"                  # debug | info | warn | error
  tls: false                         # true: HTTPS with the files below; false: plain HTTP + h2c
  cert_path: ""                      # PEM certificate chain (tls: true only)
  key_path: ""                       # PEM private key (tls: true only)

database:
  path: "./data/yals.db"             # SQLite database (auto-created)
```

| Key | Meaning |
|---|---|
| `server.host` / `server.port` | Bind address and the single port for web + gRPC |
| `server.password` | Password for the `/control` panel (empty disables the panel; use 12+ characters) |
| `server.tls` | `true`: HTTPS with `cert_path`/`key_path` (both required; reloaded automatically when the files change). `false` (default): plain HTTP/1.1 + cleartext HTTP/2 (h2c) on the same port, for running behind nginx/Caddy/HAProxy that terminates TLS. `"true"`/`"false"` in quotes also work |
| `server.cert_path` / `server.key_path` | PEM certificate (full chain) and private key; ignored when `tls: false` |
| `database.path` | SQLite file path |

Client IPs (for logs and rate limiting) come from `X-Real-IP` /
`X-Forwarded-For` only when the request arrives from a loopback or private
address — i.e. from a reverse proxy on the same host or network. Direct internet
clients can't spoof them, so there is no switch to configure.

Latency-probe targets are configured separately in `targets.yaml` (editable from
the control panel — see [Monitoring](#monitoring-status--probes)).

---

## Running the server

```bash
./yals_server -c config.yaml -w ./web
```

| Flag | Default | Description |
|---|---|---|
| `-c` | `config.yaml` | Path to the configuration file |
| `-w` | `./web` | Path to the built web frontend directory |
| `-version` | — | Print version + bundled plugins and exit |

The server listens on `host:port` for **both** the web UI / REST API and agent
gRPC connections.

---

## Registering and running an agent

Agents are defined in the control panel, not in a local file.

1. Open `https://<server>:<port>/control`, log in with `server.password`.
2. Click **New**, fill in:
   - **Agent Name**, **Group**, optional **Location / Datacenter / Test IP /
     Description**.
   - One or more **commands** (shell template or built-in plugin) — see
     [Command templates and plugins](#command-templates-and-plugins).
   - A **Token** (use *Generate* for a random one).
3. **Save**. The panel shows the agent **UUID** and **Token** and an install
   command template.
4. Run the agent on the node host:
   ```bash
   ./yals_agent -s <server-host> -p <port> -u <uuid> -t <token>
   ```
   To keep the token out of the process list, pass it via the environment
   instead: `YALS_AGENT_TOKEN=<token> ./yals_agent -s ... -p ... -u ...`
   (the installer stores it in a root-only `/etc/yals/agent.env`).

| Flag | Default | Description |
|---|---|---|
| `-s` | — | Server host/address (required) |
| `-p` | `443` | Server port (required) |
| `-u` | — | Agent UUID from the control panel (required) |
| `-t` | — | Agent token from the control panel (required; or env `YALS_AGENT_TOKEN`) |
| `-plaintext` | `false` | Connect without TLS (cleartext h2c) — for a `tls: false` server reached directly on a trusted private network |
| `-ca` | — | PEM file with extra CA / self-signed certificates to trust for the server |
| `-insecure` | `false` | Skip certificate verification (not recommended) |
| `-version` | — | Print version + bundled plugins and exit |

Over TLS the agent verifies the server certificate against the system CA store
and the `-s` host name, exactly like a browser. Use `-ca` for a self-signed or
private-CA certificate. IPv6 literals work for `-s`, with or without brackets.

On connect the agent performs a handshake, downloads its allowed command set, and
opens a bidirectional gRPC stream. It auto-reconnects if the connection drops.
Editing the agent in the control panel pushes a live config reload.

---

## Using the looking glass

1. Open `https://<server>:<port>/`.
2. Select a node from the **Servers** list (online nodes are selectable).
3. Choose a **command** and, if required, an **IP version** (Auto/IPv4/IPv6).
4. Enter a **target** (IP address or domain) and click **Run**.
5. Output streams live; click **Stop** to abort a running command.

Targets are validated as an IP address or domain name. Per‑IP rate limiting
applies (configurable in the control panel under *Runtime Settings*).

---

## Command templates and plugins

Each command is either a **shell template** or a **built-in plugin**.

### Shell templates

A template is a command line run on the agent host. The target is inserted via
the optional `{target}` placeholder; if the placeholder is absent the target is
appended at the end:

| Template | Target | Executed |
|---|---|---|
| `ping -c 4` | `1.1.1.1` | `ping -c 4 1.1.1.1` |
| `dig {target} +short` | `1.1.1.1` | `dig 1.1.1.1 +short` |
| `uptime` (Ignore Target on) | — | `uptime` |

Per-command options:

- **Ignore Target Input** — the command takes no target.
- **Maximum Queue** — cap on concurrent executions of this command (0 = unlimited).

### Built-in plugins

Selectable from a dropdown (no free-text typos). Bundled plugins:

| Plugin | Purpose |
|---|---|
| `mtr` | MTR route/latency trace |
| `tcping` | TCP connect latency to `host:port` |
| `udping` | UDP reachability probe |
| `speedtest` | iperf3 + HTTP download speed test (target-less) |
| `geekbench6` | Geekbench 6 single-core benchmark (target-less) |

Some plugins **force** `ignore_target` and/or `maximum_queue` (e.g. `speedtest`
ignores the target); the control panel shows those fields as plugin‑controlled.
Plugin tools (e.g. `mtr`, `iperf3`) must be installed on the agent host.

---

## One-line install (systemd)

The install scripts build from source on the target host (clone → compile →
deploy → delete the source) and set up a systemd service. They auto-detect the
package manager (apt/dnf/yum/pacman/apk/zypper) and install `curl`, `tar` and
`git` if missing.

Toolchain versions are checked against the source being built, on every install
**and every `update`**, so new requirements are picked up without editing the
scripts:

- **Go** — must satisfy the `go`/`toolchain` directive in `go.mod` (patch level
  included). If it is missing or older, the latest stable release is installed
  to `/usr/local/go` from go.dev (falling back to golang.google.cn), verified
  against its SHA‑256. If neither is reachable and Go 1.21+ is present, the exact
  toolchain is fetched through your `GOPROXY` instead.
- **Node.js** (server only) — must satisfy `engines.node` in
  `frontend/package.json` (currently 22.18+). If it is missing or older, the
  matching LTS is installed via NodeSource (apt/dnf/yum), falling back to the
  checksum-verified official build from nodejs.org in `/usr/local/node`.
- **npm packages** — installed exactly from `package-lock.json` (`npm ci`).

systemd is required.

**Server** — pull and run the installer in one line:

```bash
curl -fsSL https://raw.githubusercontent.com/K4NAgod/YALS/refs/heads/main/install_server.sh \
  | sudo bash -s -- --server-host 0.0.0.0 --server-port 8080 --server-password 'your_password'
# update in place later (from a checkout):
sudo ./install_server.sh update
```

**Agent** — same pattern (or click **Install** on the agent's row in the control
panel, which copies this command with the right uuid/token):

```bash
curl -fsSL https://raw.githubusercontent.com/K4NAgod/YALS/refs/heads/main/install_agent.sh \
  | sudo bash -s -- --server-host lg.example.com --server-port 443 --uuid <uuid> --token <token>
# update in place later (rebuilds + restarts, reuses the existing service params):
sudo ./install_agent.sh update
```

Server options `--tls-cert <pem> --tls-key <pem>` enable HTTPS; without them the
server is installed with `tls: false` for use behind a TLS-terminating proxy.
Agent options: `--plaintext` (connect to a `tls: false` server directly, private
networks only), `--ca <pem>` (trust a self-signed/private CA), `--insecure`.

Optional for both: `--repo <git-url-or-local-path>` and `--ref <branch/tag>`
(or env `YALS_REPO_URL` / `YALS_REPO_REF`) to build from a specific source —
including a **local repository path**. Services:
`systemctl status yals.service` / `systemctl status yals_agent.service`.

---

## Reverse proxy (public deployment)

The agent↔server link is a long-lived gRPC/HTTP2 stream on the same port as the
web UI. The proxy must forward it as **HTTP/2** (`grpc_pass` in nginx) — a plain
`proxy_pass` or an HTTP/1.1 hop makes the server answer the gRPC call from its
web handler and the agent fails with `404 / Unimplemented`. Use long timeouts so
the stream is not cut. Agents then connect to the proxy's hostname and port and
trust its real certificate through normal CA validation.

### Recommended: `tls: false` (the proxy owns TLS)

Run YALS in plain HTTP mode on loopback and let the proxy terminate TLS:

```yaml
server:
  host: "127.0.0.1"
  port: 8080
  tls: false
```

nginx — gRPC paths (`/proto.AgentService/…`) go to `grpc_pass grpc://` (h2c),
everything else to a normal `proxy_pass` with buffering off for the live
command output (SSE):

```nginx
server {
    listen 443 ssl;
    http2 on;                       # nginx < 1.25.1: use "listen 443 ssl http2;" instead
    server_name lg.example.com;

    ssl_certificate     /etc/letsencrypt/live/lg.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/lg.example.com/privkey.pem;

    location /proto.AgentService/ {
        grpc_pass grpc://127.0.0.1:8080;
        grpc_set_header X-Real-IP $remote_addr;
        grpc_read_timeout  3600s;
        grpc_send_timeout  3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;          # stream command output immediately
        proxy_read_timeout 3600s;
    }
}
```

Caddy (automatic HTTPS; `h2c://` speaks cleartext HTTP/2 to YALS for both the
web UI and gRPC):

```caddyfile
lg.example.com {
    reverse_proxy h2c://127.0.0.1:8080 {
        flush_interval -1
    }
}
```

Agents: `./yals_agent -s lg.example.com -p 443 -u <uuid> -t <token>`. On a
trusted private network an agent can also skip the proxy and dial the h2c port
directly with `-plaintext` (unencrypted — the token is sent in the clear).

> With `tls: false` the port itself is unencrypted: bind it to `127.0.0.1` or a private
> address that only the proxy can reach. The server logs a warning otherwise.

### `tls: true` (YALS serves the certificate itself)

```yaml
server:
  host: "0.0.0.0"
  port: 443
  tls: true
  cert_path: "/etc/letsencrypt/live/lg.example.com/fullchain.pem"
  key_path: "/etc/letsencrypt/live/lg.example.com/privkey.pem"
```

No proxy needed; browsers and agents connect to `https://lg.example.com`
directly. Renewed certificate files are reloaded within about 30 seconds.

Note: many CDNs break long-lived gRPC streams. If you front this with a CDN,
either ensure it supports gRPC/HTTP2 end-to-end, or point agents at the origin /
a non-proxied hostname while browsers use the CDN.

---

## HTTP API reference

All endpoints are served on the configured port (HTTPS with `tls: true`, plain HTTP otherwise).

Public (looking glass):

| Method | Path | Description |
|---|---|---|
| GET | `/` | Looking Glass UI (`/control` for the panel) |
| GET | `/api/node?session_id=…` | Nodes, groups, and counts |
| POST | `/api/exec?session_id=…` | Execute a command; streams output via SSE |
| POST | `/api/stop?session_id=…` | Stop a running command |
| GET | `/api/status?session_id=…` | Latest system metrics for all agents |
| GET | `/api/probes?session_id=…&agent=&group=&window=` | Aggregated latency table |
| GET | `/api/probes/meta?session_id=…` | Agents + grouping values for the Probes UI |

The `session_id` is generated client-side (format `session_<uuid>`); it
correlates a command with its live output and stop signal.

Control panel (require `Authorization: Bearer <token>` from `/api/control/login`):

| Method | Path | Description |
|---|---|---|
| POST | `/api/control/login` | Log in with the server password → bearer token |
| GET | `/api/control/session` | Validate the current token |
| POST | `/api/control/logout` | Revoke the current token |
| GET / POST | `/api/control/agents` | List / create agents |
| PUT / DELETE | `/api/control/agents/{uuid}` | Update / delete an agent |
| GET / PUT | `/api/control/runtime` | Get / set runtime settings (rate limit, gRPC keepalive) |
| GET | `/api/control/plugins` | List built-in plugins and their override metadata |
| GET / PUT | `/api/control/targets` | Read / write the probe interval + `targets.yaml` |

---

## Monitoring (status + probes)

YALS has a built-in monitoring subsystem (no external Prometheus/Grafana needed):

- **Status** (`/status`) — a live card per agent showing CPU, memory and disk
  usage, network up/down bandwidth, and cumulative up/down traffic. Agents
  collect these (via gopsutil) and report them over the existing gRPC stream;
  the latest snapshot per agent is stored in SQLite.
- **Probes** (`/probes`) — a latency table. Each agent periodically ICMP-pings the
  targets defined in `targets.yaml` and reports latest latency, average latency
  and packet loss. Pick a vantage **agent** and a **group** (All / Location / ISP
  / Protocol) on the left, and a **time window** (1h / 6h / 12h / 24h) on the
  right. Probe results are retained for 24h.

`targets.yaml` is the single source of probe targets — each entry has one or more
IPs and a `labels` block (`name`, `location`, `isp`, `protocol`). `name` is the
unique tracking key: rename or remove a target and its old data is purged
immediately. Edit it visually from the control panel's **Monitoring** section; the
server hot-reloads it and pushes the new config to all online agents.

---

## Security notes

- **TLS:** with `tls: true` the server uses only the operator's certificate and
  agents verify it with standard CA validation (or a CA passed via `-ca`). With
  `tls: false` transport security is the reverse proxy's job; keep the port
  reachable only by the proxy (the server warns when it binds a non-loopback
  address). Agents dialing such a port directly need `-plaintext`, which sends
  the agent token unencrypted.
  - **Behind a CDN/proxy:** the agent↔server link is a long‑lived gRPC/HTTP2
    stream, so the proxy must forward it as HTTP/2 (`grpc_pass`; a plain
    `proxy_pass` or an HTTP/1.1 hop makes the server answer the gRPC call from
    its web handler → `404 / Unimplemented`). Many CDNs break long‑lived gRPC
    streams; point agents at a non-proxied hostname if needed.
- **Tokens & secrets:** control sessions and agent tokens are generated with a
  CSPRNG; the control password and agent/gRPC tokens are compared in constant
  time.
- **Login throttling:** 5 failed logins from one IP within 15 minutes lock that
  IP out for 15 minutes (`429` + `Retry-After`).
- **HTTP hardening:** request bodies are size-limited, and responses carry a
  strict Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff` and a
  same-origin referrer policy.
- **Command execution:** targets may not contain whitespace or control
  characters; each command runs in its own process group with a 30-minute
  runtime cap and a 1 MiB output cap, and stopping it kills the whole tree.
- **Rate limiting:** `/api/exec` is rate‑limited per real client IP; proxy
  headers are honored only from loopback/private peers.
- **Public surface:** the looking glass and the status/probes pages are
  unauthenticated by design (they execute only admin‑defined commands, with
  targets validated as IP/domain) — restrict network access if needed.
