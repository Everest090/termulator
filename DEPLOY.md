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
4. For the template, use the versioned template in this repo,
   `coding-terminal:v1`. Its definition is in `scripts/build-e2b-template.ts`.
   It uses the pinned `python:3.11.6-bookworm` image and the same resources as
   E2B's `base` template (2 vCPU, 512 MB). Build or rebuild it in the same E2B
   project with:

   ```sh
   bun run e2b:template
   ```

   Set `E2B_TEMPLATE` to `coding-terminal:v1`. To pin one build, use the
   build ID from the build output as `coding-terminal:<build-id>`. To change
   the template, edit the definition, increase `E2B_TEMPLATE_VERSION`, build,
   test with the smoke workflow, then update `E2B_TEMPLATE` on the server and
   in GitHub. You can also set `E2B_TEMPLATE` to a template name from
   [Templates](https://console.e2b.dev/?tab=templates) in the same project,
   or leave it unset for E2B's default template (`base`). If another project
   published the template, use `project-slug/template-name`.
5. A custom template must expose the files API and support a root PTY in
   `/root` with `/bin/bash`. It must also have these required tools: `/bin/sh`,
   `/bin/bash`, `chmod`, `ln`, `readlink`, `python3`. On startup, the server
   starts and kills a short-lived probe sandbox with the selected template to
   check the files API, `/root`, a root PTY, sandbox lifetime extension, and
   the required tools. Startup fails before the server listens when the
   template is missing or incomplete. The smoke test uses `python3` or `curl`
   inside the sandbox to check blocked network access; the repo template also
   checks for `curl` at build time.

## GitHub OAuth sign-in

Create a GitHub OAuth App at **GitHub → Settings → Developer settings →
OAuth Apps → New OAuth App**. Set the **Homepage URL** to your terminal URL
and the **Authorization callback URL** to
`https://<your-host>/api/auth/github/callback`. Use the same host as
`TERMINAL_PUBLIC_URL`. Copy the Client ID and generate a Client Secret, then
set `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`. Put each
allowlisted address on the GitHub account as a verified email.

The production image runs with `NODE_ENV=production`, so it accepts only
GitHub OAuth for sign-in. The local shared code (`TERMINAL_SIGN_IN_CODE`) is
disabled in production and is not needed for deployment. If both GitHub OAuth
and the shared code are set outside production, GitHub OAuth takes priority.
The OAuth callback requires `TERMINAL_PUBLIC_URL` to match the callback URL
registered in the GitHub OAuth App.

## Secrets and settings

Set secrets in the host secret manager. Do not commit them or pass them on the
command line in production.

| Variable | Required | Secret | Value |
|---|---|---|---|
| `CONTAINER_RUNTIME` | Yes | No | `managed` |
| `E2B_API_KEY` | Yes | **Yes** | E2B project API key; starts with `e2b_` |
| `E2B_TEMPLATE` | No | No | Template reference; use `coding-terminal:v1` from this repo, or omit for the default template |
| `TERMINAL_ALLOWED_EMAILS` | Yes | No | Comma-separated approved emails; each must be a verified email on the GitHub account |
| `GITHUB_OAUTH_CLIENT_ID` | Yes | No | Client ID from the GitHub OAuth App |
| `GITHUB_OAUTH_CLIENT_SECRET` | Yes | **Yes** | Client Secret from the GitHub OAuth App |
| `TERMINAL_PUBLIC_URL` | Yes | No | Public base URL, for example `https://terminal.example.com`; the OAuth callback is `<url>/api/auth/github/callback` |
| `TERMINAL_SESSION_SECRET` | Yes | **Yes** | Long random value; keep it stable across restarts |
| `TERMINAL_WORKSPACES_DIR` | Recommended | No | Absolute path on the persistent disk |
| `TERMINAL_HOST` | Optional | No | Keep `0.0.0.0` in the documented container setup; bind the published host port to `127.0.0.1` behind a proxy |
| `PORT` | Optional | No | Whole number from `1` to `65535`; default `3000` |
| `TERMINAL_MAX_SESSIONS` | Optional | No | Positive whole number, default `10` |
| `TERMINAL_AUDIT_LOG` | Optional | No | File path on a writable volume, or unset/`-` for stdout |
| `TERMINAL_METRICS_TOKEN` | Optional; set it to protect metrics and enable operator workspace delete | **Yes** | Bearer token required by `GET /api/metrics` and `POST /api/operator/workspaces/delete` when set; operator delete returns 503 when unset |
| `TRUST_PROXY` | Optional | No | Set to `1` only behind a trusted proxy that sets `X-Forwarded-For` |

Do not set `TERMINAL_LOCAL_OPEN=1` or `TERMINAL_SIGN_IN_CODE` in a deployment.
The managed runtime and production always require GitHub OAuth sign-in. If
`TERMINAL_SESSION_SECRET` is missing, the server makes a random secret at
startup, so every user must sign in again after a restart.

Do not set `TERMINAL_TEST_SKIP_E2B_RESET=1` in a deployment. It skips managed
startup E2B reclamation and the template check only when `NODE_ENV=test`, and
the server then logs a `WARNING` that both checks were skipped. With any other
`NODE_ENV` (for example `production`), the flag has no effect and both startup
checks run. The documented container setup does not set this flag.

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
- Allow outbound HTTPS to `github.com` for the OAuth redirect and token exchange
  and to `api.github.com` for the verified email lookup. Set
  `TERMINAL_PUBLIC_URL` to the public HTTPS origin so the callback URL matches
  the GitHub OAuth App.
- The reverse proxy must pass WebSocket upgrades for `/ws`, accept request
  bodies of at least 33 MB, and allow idle connections longer than 15 minutes.
  See [HTTPS reverse proxy example (nginx)](#https-reverse-proxy-example-nginx)
  for a tested configuration that meets these requirements.
- Give the process at least 75–90 seconds after `SIGTERM` to stop sessions
  and save files. The server waits up to 70 seconds: 15 seconds to stop the
  PTY, 30 seconds to save the workspace, 15 seconds to kill the sandbox and
  10 seconds of margin. If the deadline is reached, the server logs an error
  and exits with status 1.
- Run one server instance. Live sessions, upload/download tokens and the
  WebSocket token signing key are held in memory per process. A second
  instance cannot see or stop sessions on the first, and tokens issued by one
  instance are rejected by another. The sign-in cookie secret does not change
  this. On startup, a managed server takes a renewable lease in
  `TERMINAL_WORKSPACES_DIR` before E2B cleanup and refuses to start while
  another live server holds that store. The lease has a 2 second heartbeat and
  expires after 10 seconds without one. A lease from a stopped process on the
  same host is reclaimed at once; a lease from another hostname is reclaimed
  after 10 seconds. This lease only protects servers that share one workspace
  store. It does not stop a server that uses a different empty disk, so you
  must still run one server for each E2B project.
- Use one deployment per E2B project. On startup, the managed runtime lists
  and kills every E2B sandbox tagged `app=coding-terminal` in the API key's
  project. Startup fails if this reclamation fails. After reclamation, the
  server creates a short-lived probe sandbox with the configured template (or
  the default `base` template), checks the files API, `/root`, the required
  tools, a root PTY and sandbox lifetime extension, then kills it. Startup
  fails with an `E2B template check failed` message before the server listens
  when the template is missing or cannot start, or when a required tool is
  missing.
  The probe uses the same kill-first, attempt-scoped reclamation cleanup as
  session sandboxes and carries `app=coding-terminal`, so a later startup
  reclamation removes one left by a failed cleanup; startup fails if the probe
  cannot be removed. New sandboxes carry the same tag plus the session ID, workspace ID,
  and a unique attempt ID, and each create sends an idempotency key. After a
  failed or cancelled create, the server tries to reclaim only the sandbox
  tagged for that attempt, so a newer attempt for the same session is never
  removed. If that reclaim fails, or a stop could not kill its sandbox, the
  next start for the session or workspace retries before creating another
  sandbox, and fails instead of creating a duplicate if the retry cannot
  finish.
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

`bun run check` is the fast check. CI runs it in a separate `fast-check` job
on a clean checkout. The job installs dependencies with
`bun install --frozen-lockfile`, runs `bun run check` without preparing the
sandbox image or installing nginx, and then runs `test ! -e .runtime/rootfs`
to confirm that no sandbox image was created.

With `E2B_API_KEY` and optional `E2B_TEMPLATE` set in the environment, run the
real E2B tests. They need `python3` on the test host and create real E2B
sandboxes. The tests check the runtime directly and through the app server:

```sh
bun run test:e2b
```

The `.github/workflows/e2b-smoke.yml` workflow runs the same tests every week
and can be started by hand. Add repository secrets `E2B_API_KEY` and, when
needed, `E2B_TEMPLATE`. The workflow fails with a clear message when
`E2B_API_KEY` is absent, empty, or only whitespace; it does not skip the run.
Without `E2B_TEMPLATE`, the tests use E2B's default `base` template. To check a
custom template, set the `E2B_TEMPLATE` secret to `coding-terminal:v1` (after
`bun run e2b:template` builds it in the same project) and start the workflow by
hand in GitHub. A local run without `E2B_TEMPLATE` uses only the default
template. The workflow also builds the production image, starts it in
production mode with a named volume, and runs a real managed terminal session
through the browser API. It checks the command output, the saved `/root` file
and session cleanup. To run the image session check by hand, build the image as
`coding-terminal:e2b-smoke` and run
`bun run scripts/e2b-image-smoke.ts coding-terminal:e2b-smoke` with
`E2B_API_KEY` set.

The container job checks that the production image fails cleanly before
listening when `E2B_API_KEY` is missing or rejected. CI runs `bun audit` for
dependency advisories and scans the built image with Trivy for fixable HIGH and
CRITICAL vulnerabilities. The container job also checks the backup restore
flow. The image smoke script starts a local fake GitHub OAuth provider so the
production image signs in through its normal OAuth callback without a real
GitHub account.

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

The container entrypoint starts as root, gives the workspace folder to the
non-root `bun` user, then starts the server as `bun`. This also fixes a root-owned
bind mount or cloud disk. With a bind mount instead of a named volume, the
entrypoint must be able to change the folder owner. Put the reverse proxy in
front of `127.0.0.1:3000` and enable WebSocket forwarding for `/ws`.

## HTTPS reverse proxy example (nginx)

The repo includes a tested nginx example at
[`deploy/nginx/coding-terminal.conf`](deploy/nginx/coding-terminal.conf). It:

- serves HTTPS with TLS 1.2 and 1.3 and redirects HTTP to HTTPS;
- forwards WebSocket upgrades for `/ws` with `proxy_http_version 1.1`;
- accepts request bodies up to 33 MiB, the largest upload the app allows, and
  rejects larger bodies at the proxy with HTTP 413;
- sets one hour idle timeouts for proxies, uploads and slow clients, longer than
  the 15 minute minimum;
- sends `Host`, `X-Real-IP`, `X-Forwarded-Host` and `X-Forwarded-Proto: https`
  so sign-in cookies get the `Secure` flag;
- replaces any client `X-Forwarded-For` value with `$remote_addr`. The app uses
  the first address in `X-Forwarded-For` when `TRUST_PROXY=1`, so replacing the
  header stops a client from faking its IP address.

To use the example on a host with a public DNS name:

1. Point the domain's `A` and/or `AAAA` records at the host. Open ports 80
   and 443 in the firewall.
2. Install nginx and Certbot, then get a certificate. Stop nginx first if it is
   already running. The hooks stop and start nginx during renewals so the
   standalone challenge can bind port 80:

   ```sh
   sudo apt-get install -y nginx certbot
   sudo certbot certonly --standalone \
     --pre-hook "systemctl stop nginx" \
     --post-hook "systemctl start nginx" \
     -d terminal.example.com
   ```

   Replace `terminal.example.com` with your domain. Certbot writes the files
   to `/etc/letsencrypt/live/terminal.example.com/`.
3. Copy the example, replace every `terminal.example.com` with your domain,
   enable the site and reload nginx:

   ```sh
   sudo cp deploy/nginx/coding-terminal.conf /etc/nginx/sites-available/coding-terminal.conf
   ```

   Edit `/etc/nginx/sites-available/coding-terminal.conf` and replace every
   `terminal.example.com` with your domain. Then enable the site and reload
   nginx:

   ```sh
   sudo ln -sf /etc/nginx/sites-available/coding-terminal.conf /etc/nginx/sites-enabled/coding-terminal.conf
   sudo nginx -t
   sudo systemctl reload nginx
   ```

4. Start the app on `127.0.0.1:3000` and set `TRUST_PROXY=1`. Set
   `TERMINAL_PUBLIC_URL=https://terminal.example.com` and register
   `https://terminal.example.com/api/auth/github/callback` as the GitHub OAuth
   App callback URL. Keep the app port private. With Docker, publish it to the
   host loopback with `-p 127.0.0.1:3000:3000` instead of `-p 3000:3000`. On a
   bare host, set `TERMINAL_HOST=127.0.0.1`. Do not open port 3000 to the
   public network.
5. Check the proxy from another machine:

   ```sh
   curl -I http://terminal.example.com/api/ready
   curl -fsS https://terminal.example.com/api/ready
   curl -fsS https://terminal.example.com/api/health
   ```

   The first request returns HTTP 308 and points to HTTPS. The other two
   return HTTP 200. Then open the HTTPS site, sign in, check that the browser
   shows the sign-in cookie as `Secure`, start a terminal session, upload a
   file, download `workspace.zip` and stop the session.

The `tests/reverse-proxy.test.ts` test runs this example in nginx with a
self-signed certificate and a local sandbox. It checks the HTTP to HTTPS
redirect, verified TLS, HTTPS readiness, the `Secure` cookie,
`X-Forwarded-For` replacement with `TRUST_PROXY=1`, a real 33 MiB upload
through `/api/workspace/upload` with a live session, the uploaded files in the
sandbox and workspace usage, HTTP 413 from nginx for one extra byte, a real
WebSocket upgrade for the app `/ws`, and WebSocket frame echo through the
tunnel. The upload uses four 7.75 MiB files plus a non-file padding field so
the multipart body is exactly 33 MiB while the files stay under the 10 MiB
file and 32 MiB workspace limits.

The test needs the local container image and nginx. The `bun run test` command
sets up the image, and CI installs nginx before it runs this test as part of
`bun test`. Run it locally with:

```sh
bun test tests/reverse-proxy.test.ts
```

If nginx is not installed, the integration test is skipped outside CI. The
static config checks still run.

## Render staging

The repo includes `render.yaml`, a Blueprint for a paid Render staging web
service. Render supplies HTTPS, the reverse proxy and WebSockets, and checks
`/api/ready`. The Blueprint sets one instance, plan `0.5c-512mb` (0.5 CPU,
512 MB), and a 1 GB disk at `/data/workspaces`. It sets `PORT=10000` to match
Render's routed port, `TRUST_PROXY=1` to use Render's forwarded client IP, and
`E2B_TEMPLATE=coding-terminal:v1`.

To create the staging service:

1. Sign in at [Render](https://dashboard.render.com/) and connect the private
   GitHub repo `Everest090/coding-terminal`.
2. Create a GitHub OAuth App for the staging URL. Set the homepage to
   `https://coding-terminal-staging.onrender.com` and the authorization
   callback URL to
   `https://coding-terminal-staging.onrender.com/api/auth/github/callback`.
   Copy its Client ID and create a Client Secret.
3. Click **New → Blueprint** and select the repo. Render reads `render.yaml`
   from `main`.
4. Enter values for the variables with `sync: false`: `E2B_API_KEY` from the
   same E2B project as the template, `TERMINAL_ALLOWED_EMAILS`,
   `GITHUB_OAUTH_CLIENT_ID`, and `GITHUB_OAUTH_CLIENT_SECRET`. The Blueprint
   sets `TERMINAL_PUBLIC_URL` to `https://coding-terminal-staging.onrender.com`.
   Change it if you use another service URL or a custom domain, and update the
   GitHub OAuth App callback URL to match. Render generates
   `TERMINAL_SESSION_SECRET` and `TERMINAL_METRICS_TOKEN`. Confirm the paid plan
   and the 1 GB disk.
5. Apply the Blueprint and wait for the build, deploy and health check to pass.
   Open `https://coding-terminal-staging.onrender.com`.
6. Sign in with GitHub, run a command, upload a file, download `workspace.zip`,
   stop the session, and check `/api/ready` and `/api/health`.

Render limits for this setup:

- A persistent disk needs a paid web service ($7/month for `0.5c-512mb` plus
  $0.25/month for a 1 GB disk at the time of writing). A disk limits the
  service to one instance and disables zero-downtime deploys.
- Render does not let a service with a disk change the default 30 second
  shutdown delay. The server tries to stop sessions and save workspaces for up
  to 70 seconds on `SIGTERM`; a slow stop that passes 30 seconds on Render is
  cut off. Normal stops take less than a second.
- Render mounts a new disk as root. The image entrypoint starts as root, gives
  the workspace folder to `bun`, then starts the server as `bun`.
- Add a custom domain under **Settings → Custom Domains** when one is
  available. Render supplies and renews the TLS certificate.

## Backups

The persistent volume holds every saved workspace. Back it up regularly and
test the restore. For a simple copy, stop the container first so files are not
changing during the copy, or use a disk snapshot from the host. A named volume
can be backed up with the helper script:

```sh
bash scripts/backup-volume.sh coding-terminal-data "$PWD"
```

The script uses a temporary Alpine container to read the volume and write
`coding-terminal-data.tgz` into the current folder.

Restore into a fresh volume before the first real deploy, and keep the backup
outside the server. Stop the container first. Then restore the archive into the
volume with the helper script:

```sh
bash scripts/restore-volume.sh coding-terminal-data "$PWD"
```

The script uses a temporary Alpine container to unpack
`coding-terminal-data.tgz` into the volume. It then sets the volume owner back
to user and group `1000`, which is the non-root `bun` user in the image.
Without that step, restored files could be owned by root and the server could
not save workspaces. The container CI job runs the same backup and restore
scripts. It checks the restored owner and checks that the `bun` user can read a
restored file and write a new file in the restored workspace folder.

Start the container again and check `/api/health` and a saved file.

## Health checks

**Liveness:** `GET /api/health` must return HTTP 200 with `"ok": true`.

**Readiness:** `GET /api/ready` must return HTTP 200 with `"ready": true`.
It returns HTTP 503 when the runtime is not ready, the workspace store is not
writable, sign-in is required and not configured, or the server is shutting
down. The response has these fields:

```json
{
  "ok": true,
  "ready": true,
  "containerImageReady": true,
  "workspaceStoreReady": true,
  "runtime": "managed",
  "authConfigured": true,
  "signInRequired": true,
  "shuttingDown": false
}
```

`/api/health` is a liveness check. It returns HTTP 200 even when the
workspace store is not writable or the server is shutting down. In managed
mode, production startup refuses to listen when `E2B_API_KEY` is missing or
rejected, so a missing-key `/api/health` response is reachable only with the
test-only startup skip. Use `/api/ready` for readiness and for load balancer
health checks. The Docker health check uses `/api/ready`.

In managed mode, `containerImageReady` only checks that `E2B_API_KEY` is not
empty. The readiness route does not call E2B or check E2B quota, concurrency
or reachability. `workspaceStoreReady` checks that the workspace disk can
create the folders and replace the files used by saves, locks and shared
limits. It is `false` when the disk is missing, read-only, or full. Startup
does call E2B: it reclaims tagged sandboxes, then creates and kills a
short-lived probe sandbox with the configured template to check the required
tools, root PTY and sandbox lifetime extension. If `E2B_API_KEY` is missing,
E2B rejects the key, E2B is unreachable, the template is missing, or the
template check fails, startup fails with status 1 and the server does not
listen. A real session remains the check for full session behavior and quota.
The Dockerfile pins the `oven/bun:1.3.14-alpine` base image by digest and runs
`apk upgrade` in the runtime stage so the image includes Alpine security
updates.

**Sign-in configuration:** `GET /api/auth/me` without a cookie should return:

```json
{
  "configured": true,
  "methods": { "github": true, "code": false },
  "signedIn": false
}
```

**Metrics:** `GET /api/metrics` returns `"runtime": "managed"` and session
counters. It needs no cookie. When `TERMINAL_METRICS_TOKEN` is unset, anyone
who can reach the server can read it. For a public deployment, set
`TERMINAL_METRICS_TOKEN` to a long random secret and send
`Authorization: Bearer <token>`. A missing or wrong token returns 401 with
`WWW-Authenticate: Bearer`. The same token enables
`POST /api/operator/workspaces/delete`; when the token is unset, that route
returns 503. The operator route accepts JSON with exactly one of `workspaceId`
or `email`, plus optional boolean `force`. Without `force` it returns 409 for
a live, starting or ending session; with `force: true` it ends those sessions
with a normal save, then deletes the saved workspace and its files. A delete
of a missing saved workspace returns `deleted: false`, `bytesRemoved: 0` and
adds no `workspace.deleted` audit event or delete counter. Restrict
both routes at the reverse proxy as well if they should not be public.

**Logs:** Startup log must include `(runtime: managed)`. There must be no
warning about missing sign-in settings, a missing `E2B_API_KEY`, or a missing
`TERMINAL_SESSION_SECRET`. A test server started with `NODE_ENV=test` and
`TERMINAL_TEST_SKIP_E2B_RESET=1` logs:
`WARNING: TERMINAL_TEST_SKIP_E2B_RESET=1 skipped the managed startup E2B sandbox reclamation and template check because NODE_ENV=test. Never set this flag in a deployment.`
If startup fails before listening, the log includes the error, such as
`Managed E2B startup check failed: E2B_API_KEY is not set. Set E2B_API_KEY for the managed runtime.`
or `E2B template check failed for E2B_TEMPLATE "name": ...`.

**Final check:** sign in once, run a terminal command, upload a file, download
`workspace.zip`, and stop the session. Then check that `/api/ready` returns
HTTP 200 and `/api/metrics` shows the session ended and active sessions return
to zero.
