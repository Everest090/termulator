# Deploy with the managed E2B runtime

This guide runs the server as one long-running Bun process. E2B runs each
terminal sandbox in the cloud. The server host does not need Docker, root
access, cgroups, user namespaces, or the local Alpine root filesystem.

## Files

The production image builds from these files:

- `Dockerfile` and `.dockerignore`
- `package.json` and `bun.lock`
- Build inputs: `index.html`, `tsconfig.json`, `vite.config.ts`, `src/client/`, `src/shared/`
- Server code: `src/server/`
- Built page: `dist/` (the image builds it from source)

Do not copy `.env` into the image. The repo `.env` has local preview values,
including a known sign-in code. The image does not copy it.

The server needs a persistent writable disk for `TERMINAL_WORKSPACES_DIR`.
It stores saved workspaces, `.locks/`, and `.limits/state.json` there. The
server limits saved workspaces to 64 folders and 256 MB total. Set the disk to
at least 1 GB to leave room for temporary zip files in `/tmp` and other data.
The image uses `/data/workspaces` by default.

## Get the E2B API key and template

1. Sign in or sign up at [E2B Console](https://console.e2b.dev/).
2. Select the project that will own the sandboxes. API keys and templates
   belong to one project, so use the same project for both.
3. For the API key, open [API keys](https://console.e2b.dev/?tab=keys), create
   or copy a key, and save it as `E2B_API_KEY`. The key starts with `e2b_`.
   Save it as a secret. Do not paste it into chat or commit it.
4. For the template, open [Templates](https://console.e2b.dev/?tab=templates)
   and read the template name. Set `E2B_TEMPLATE` to that name. Leave
   `E2B_TEMPLATE` unset to use E2B's default template (`base`). If another
   project published the template, use `project-slug/template-name`.
5. A custom template must support a root PTY in `/root` with `/bin/bash`,
   expose the files API, and have `/bin/sh` with `chmod`, `ln`, and `readlink`.
   The tests also need `curl` or `python3` inside the sandbox to check blocked
   network access. If neither exists, the smoke test fails with `NET-NO-TOOL`.

## Secrets and settings

Set secrets in the host secret manager. Do not commit them or pass them on the
command line in production.

| Variable | Required | Secret | Value |
|---|---|---|---|
| `CONTAINER_RUNTIME` | Yes | No | `managed` |
| `E2B_API_KEY` | Yes | **Yes** | E2B project API key; starts with `e2b_` |
| `E2B_TEMPLATE` | No | No | Template name from the same E2B project; omit for the default template |
| `TERMINAL_ALLOWED_EMAILS` | Yes | No | Comma-separated approved emails |
| `TERMINAL_SIGN_IN_CODE` | Yes | **Yes** | Long random shared code |
| `TERMINAL_SESSION_SECRET` | Yes | **Yes** | Long random value; keep it stable across restarts |
| `TERMINAL_WORKSPACES_DIR` | Recommended | No | Absolute path on the persistent disk |
| `TERMINAL_HOST` | Optional | No | Keep `0.0.0.0` in the documented container setup; bind the published host port to `127.0.0.1` behind a proxy |
| `PORT` | Optional | No | Whole number from `1` to `65535`; default `3000` |
| `TERMINAL_MAX_SESSIONS` | Optional | No | Positive whole number, default `10` |
| `TERMINAL_AUDIT_LOG` | Optional | No | File path on a writable volume, or unset/`-` for stdout |
| `TERMINAL_METRICS_TOKEN` | Optional; set it to protect metrics | **Yes** | Bearer token required by `GET /api/metrics` when set |
| `TRUST_PROXY` | Optional | No | Set to `1` only behind a trusted proxy that sets `X-Forwarded-For` |

Do not set `TERMINAL_LOCAL_OPEN=1`. The managed runtime always requires
sign-in. If `TERMINAL_SESSION_SECRET` is missing, the server makes a random
secret at startup, so every user must sign in again after a restart.

Generate long random values with `openssl rand -hex 32`. Use a different value
for each secret. `E2B_SMOKE` is only for the opt-in E2B tests.

## Host requirements

- Bun `1.3.14` is pinned in the image. To run without a container, install the
  same Bun version.
- Use a host that keeps one long-running process and supports WebSockets.
  Serverless and static hosts cannot run this server.
- Allow outbound HTTPS/WSS traffic to the E2B API.
- Terminate TLS at a reverse proxy and forward traffic to the app port.
- Set `X-Forwarded-Proto: https` at the proxy so sign-in cookies get the
  `Secure` flag.
- The reverse proxy must pass WebSocket upgrades for `/ws`, accept request
  bodies of at least 33 MB, and allow idle connections longer than 15 minutes.
- Give the process at least 75–90 seconds after `SIGTERM` to stop sessions
  and save files. The server waits up to 70 seconds: 15 seconds to stop the
  PTY, 30 seconds to save the workspace, 15 seconds to kill the sandbox and
  10 seconds of margin. If the deadline is reached, the server logs an error
  and exits with status 1.
- Run one server instance. Live sessions, upload/download tokens and the
  WebSocket token signing key are held in memory per process. A second
  instance cannot see or stop sessions on the first, and tokens issued by one
  instance are rejected by another. The sign-in cookie secret does not change
  this.
- Use one deployment per E2B project. On startup, the managed runtime lists
  and kills every E2B sandbox tagged `app=coding-terminal` in the API key's
  project. Startup fails if this reclamation fails. New sandboxes carry the
  same tag plus the session and workspace IDs, and each create sends an
  idempotency key. After a failed create, the server tries to reclaim any
  sandbox tagged for that session. If that reclaim fails, the next start for
  the session or workspace retries it before creating another sandbox, and
  fails instead of creating a duplicate if the retry cannot finish.
- Use a template that meets the requirements in [Get the E2B API key and
  template](#get-the-e2b-api-key-and-template). The app creates sandboxes with
  no internet access and no public traffic. Check that E2B quota and
  concurrency cover `TERMINAL_MAX_SESSIONS`.

## Build and check

Run these commands on the source tree before release:

```sh
bun install --frozen-lockfile
bun run check
```

With `E2B_API_KEY` and optional `E2B_TEMPLATE` set in the environment, run the
real E2B tests. They need `python3` on the test host and create real E2B
sandboxes. The tests check the runtime directly and through the app server:

```sh
bun run test:e2b
```

Build the image:

```sh
docker build -t coding-terminal .
```

## Run

Create a secrets file outside the repo, for example `/etc/coding-terminal.env`,
with mode `0600`. Start the container with a named volume:

```sh
docker run -d \
  --name coding-terminal \
  --restart unless-stopped \
  --env-file /etc/coding-terminal.env \
  -p 127.0.0.1:3000:3000 \
  -v coding-terminal-data:/data/workspaces \
  coding-terminal
```

The container runs as the non-root `bun` user. With a bind mount instead of a
named volume, make the host folder writable by that user. Put the reverse proxy
in front of `127.0.0.1:3000` and enable WebSocket forwarding for `/ws`.

## Backups

The persistent volume holds every saved workspace. Back it up regularly and
test the restore. For a simple copy, stop the container first so files are not
changing during the copy, or use a disk snapshot from the host. A named volume
can be copied with a temporary container:

```sh
docker run --rm \
  -v coding-terminal-data:/data:ro \
  -v "$PWD":/backup \
  alpine tar czf /backup/coding-terminal-data.tgz -C /data .
```

Restore into a fresh volume before the first real deploy, and keep the backup
outside the server. Stop the container first. Then restore the archive into
the volume:

```sh
docker run --rm \
  -v coding-terminal-data:/data \
  -v "$PWD":/backup:ro \
  alpine tar xzf /backup/coding-terminal-data.tgz -C /data
```

Start the container again and check `/api/health` and a saved file.

## Health checks

**Liveness:** `GET /api/health` must return HTTP 200 with `"ok": true`.

**Readiness:** `/api/health` returns 200 even when `E2B_API_KEY` is missing or
the workspace store is not writable. Require all of these fields:

```json
{
  "ok": true,
  "containerImageReady": true,
  "workspaceStoreReady": true,
  "runtime": "managed",
  "authConfigured": true,
  "signInRequired": true
}
```

In managed mode, `containerImageReady` only checks that `E2B_API_KEY` is not
empty. It does not call E2B, validate the key or project, check that
`E2B_TEMPLATE` exists, or check E2B quota, concurrency or reachability. The
health route also returns 200 when the key is missing or the workspace store
is not writable, so use the fields for readiness. `workspaceStoreReady` checks
that the workspace disk can create the folders and replace the files used by
saves, locks and shared limits. It is `false` when the disk is missing,
read-only, or full. The Docker health check requires this field, so check it
in a separate readiness probe too. Startup reclamation and a real session are
the checks that call E2B. If the key is present but E2B rejects the key or is
unreachable at startup, reclamation fails and the server does not start.

**Sign-in configuration:** `GET /api/auth/me` without a cookie should return:

```json
{ "configured": true, "signedIn": false }
```

**Metrics:** `GET /api/metrics` returns `"runtime": "managed"` and session
counters. It needs no cookie. When `TERMINAL_METRICS_TOKEN` is unset, anyone
who can reach the server can read it. For a public deployment, set
`TERMINAL_METRICS_TOKEN` to a long random secret and send
`Authorization: Bearer <token>`. A missing or wrong token returns 401 with
`WWW-Authenticate: Bearer`. Restrict the route at the reverse proxy as well if
it should not be public.

**Logs:** Startup log must include `(runtime: managed)`. There must be no
warning about missing sign-in settings or a missing `E2B_API_KEY`.

**Final check:** sign in once, run a terminal command, upload a file, download
`workspace.zip`, and stop the session. Then check that `/api/metrics` shows the
session ended and active sessions return to zero.
