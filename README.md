# Coding Terminal

Coding Terminal (repository: `termulator`) is a web terminal that runs each
session in its own isolated Linux sandbox on the server. On a shared server,
users sign in with GitHub through an email allowlist. Each signed-in account
gets its own sandbox, and commands run in a real Alpine Linux shell. Files in
`/root` are saved for the next session of that account. You can upload and
download files, and the server enforces time, output, memory, CPU and disk
limits. Local development on the local runtime can use a shared sign-in code
and stays open without sign-in when no sign-in is set up; it listens on
loopback only by default.

What it does:

- Runs a real terminal (xterm.js over WebSocket) from a Bun server, with a
  real shell inside an isolated sandbox.
- Saves the files in `/root` for each signed-in account between sessions.
- Supports upload, zip download, workspace reset and delete, with size and
  file-count limits.
- Offers GitHub OAuth sign-in with an email allowlist, rate limits, audit
  events and metrics.
- Has two sandbox backends: a local runtime (Linux namespaces, chroot and
  optional cgroup v2 caps) and a managed cloud runtime (E2B).

What it does not do:

- It is not a hardened security boundary. Its limits guard against mistakes
  and simple abuse; see "Limits and what they do not cover" below.
- It does not run on static hosts, serverless platforms or Cloudflare Workers.
  It needs one long-running Bun process, or the Docker image.
- It has no anonymous public access in production, no password accounts and no
  multi-tenant administration. Sign-in is GitHub OAuth plus an allowlist.
- It does not run more than one server instance for a deployment. Run one
  server for each workspace store and each E2B project.
- Local sandboxes have no internet access and no compilers, so `pip` and
  `npm install` cannot download packages.

The project began from the Freebuff `web-app` starter. The notes demo, Worker
API, D1 database and Cloudflare build were replaced by a Bun server with a
WebSocket terminal. React and the build setup are kept.

## Run it yourself

Follow these steps to run the app on your own machine for local use. You
need Linux with user namespaces and Bun. No paid host, Docker or E2B account
is needed.

1. Install dependencies, build the page and install Chromium for the browser
   tests:

   ```sh
   bun install
   bun run build
   bunx playwright install --with-deps chromium
   ```

2. Create a private `.env` in the project root. Only `dev@local.test` may sign
   in, and the server listens on `127.0.0.1` only. `dev@local.test` is a demo
   account for these steps only; no real account or credential is included in
   this repository. Replace each placeholder with your own random value:

   ```sh
   TERMINAL_ALLOWED_EMAILS=dev@local.test
   TERMINAL_SIGN_IN_CODE=replace-with-a-long-random-sign-in-code
   TERMINAL_SESSION_SECRET=replace-with-a-long-random-session-secret
   TERMINAL_METRICS_TOKEN=replace-with-a-long-random-metrics-token
   TERMINAL_HOST=127.0.0.1
   PORT=3000
   ```

   Generate the sign-in code with `openssl rand -hex 16`. Generate the session
   secret and the metrics token with `openssl rand -hex 32`. Leave
   `TERMINAL_LOCAL_OPEN` unset so sign-in is required. Do not commit `.env`,
   and do not commit or share real secret values. `.env.example` lists the same
   settings with comments.

3. Start the app on port 3000:

   ```sh
   bun run dev
   ```

4. Open `http://127.0.0.1:3000` in your browser. Sign in with
   `dev@local.test` and the `TERMINAL_SIGN_IN_CODE` value from `.env`.

5. Run the checks:

   ```sh
   bun test
   bun run test:browser
   ```

   `bun test` runs the full suite. `bun run test:browser` builds the page and
   runs the browser tests in Chromium. On a fresh checkout, `bun run test` also
   prepares the sandbox image and builds the page before `bun test`.

## Start and check

```sh
bun install
bun run build
bun run dev        # downloads the container image, then serves on port 3000
bun run typecheck
bun run check      # fast local check to run before a push
bun run test       # end-to-end check of a real terminal session
bun run test:browser  # build and run the page tests in Chromium
```

`bun run check` validates the GitHub Actions workflow YAML, runs the typecheck,
builds the client and runs the focused server tests. It does not prepare the
sandbox container image, install nginx or run the container end-to-end tests.
CI runs `bun run check` in a separate `fast-check` job on a clean checkout. The
job installs dependencies with `bun install --frozen-lockfile`, runs
`bun run check` without preparing the sandbox image or installing nginx, and
then runs `test ! -e .runtime/rootfs` to confirm that no sandbox image was
created. This keeps the fast-check path tested.

The browser page tests need Chromium and the built page. Install Chromium once
with `bunx playwright install --with-deps chromium`. `bun run test:browser`
prepares the sandbox image, builds the page and runs the browser tests; it fails
when Chromium is missing or cannot start. `scripts/test-browser.sh` uses the
local libraries and fonts in `.runtime/chromium-libs` when that folder exists,
outside CI, and only for `LD_LIBRARY_PATH` and `FONTCONFIG_FILE` when they are
not set. It keeps values that are already set and does not apply local
defaults in CI. `bun run test` also builds the page and runs every test,
including the browser tests when Chromium can start. Outside CI, a direct
`bun test` reports the browser tests as skipped when Chromium or the built page
is missing; a Chromium install that cannot start fails the run. CI installs
Chromium and runs the browser tests with the full suite; they fail there when
Chromium is missing or cannot start.

With `bun run dev` running, `curl http://127.0.0.1:3000/api/health` must return
HTTP 200 with `"ok": true`.

For local use alone, you do not need a paid host, E2B, Render, nginx or
Docker. `bun run dev` runs the local runtime and saves files in
`.runtime/workspaces`. The `.env` from the steps above allows only
`dev@local.test` and requires the random sign-in code from `.env`; read the
code there to sign in. The `Dockerfile`, `render.yaml`,
`.github/workflows/e2b-smoke.yml` and [DEPLOY.md](DEPLOY.md) are optional and
are only needed for hosting.

To deploy with the managed E2B runtime, see [DEPLOY.md](DEPLOY.md). The repo
includes a production `Dockerfile`, `.dockerignore`, a `render.yaml`
Blueprint for Render staging, and a tested nginx HTTPS reverse proxy example
at `deploy/nginx/coding-terminal.conf`. The Dockerfile pins the Bun base image
by digest and upgrades Alpine packages in the runtime stage. CI runs
`bun audit` for dependency advisories, scans the built image with Trivy for
fixable HIGH and CRITICAL vulnerabilities, and checks that production startup
fails cleanly when `E2B_API_KEY` is missing or rejected.

`bun run test` sets up the image if needed, builds the page and runs every test in `tests/`.
The E2B tests are skipped unless `E2B_SMOKE=1`. Set `E2B_API_KEY` too so they
can run.
The tests start their own server on a free port with separate instance and
workspace folders and their own test allowlist and local sign-in code (or a
fake GitHub OAuth provider for OAuth tests), so they can run while the dev
server is running. They sign in, start a session, run a
command, check that host files and the network are hidden, and check that the
container is stopped and its folder is removed on exit. They also check that
per-sandbox process, memory, CPU and disk limits leave another session live,
that the clear stop messages work when a limit ends a session, that memory and
CPU use total cgroup caps when the host allows them or host watchdogs when
they do not, that the watchdogs also work with cgroups turned off, and that
files in `/root` are saved for the same account, come back in the next
session, stay separate for another account, recover after a server crash, and
follow the workspace size limits. The workspace store test checks backup
recovery, old workspace and temp cleanup, and the store limits. The file test
checks uploads, zip downloads, file name and path
checks, symlink safety, size limits and download authentication. The runtime
test uses a fake runtime to check the start and stop interface and the
per-user and per-IP limits without starting containers, including two limiters
that share one store. The managed runtime
test uses a fake sandbox API factory and filesystem to check sign-in, the
no-network create options, input, output, resize, stop and start failure, file
uploads, zip downloads, usage, saved workspaces and restore without network
calls. The opt-in E2B tests create real E2B sandboxes and check no network
access, file upload and download, workspace save and restore, crash cleanup,
and a terminal session through the app server.
The browser test opens the built page in Chromium and checks sign-in failure
and retry, terminal reconnect, upload and download, and reset and delete
workspace. The auth test checks the email allowlist, GitHub OAuth sign-in and callback
checks, OAuth state and cookie expiry, local shared-code sign-in, signed
cookies, sign-out, sign-in failure rate limits, API rate limits, shared rate
limit state, open local development and the closed managed and production
modes. The e2e test starts two servers on
one workspace store and checks that their shared limit store enforces live
session slots, the global session limit, API request limits and sign-in
failure limits. The race test
checks HTTP pending-start cancellation on
sign-out, sign-in and session end, plus lock contention for upload, download,
usage, save, prune and server shutdown. The sandbox-cgroup test checks cgroup
setup for memory and CPU, the fallback modes and the pre-attach process gate.
The sandbox-cpu test checks process-tree CPU accounting, cgroup CPU usage and
the fallback CPU watchdog. The sandbox-memory test checks process-tree memory
accounting, sandbox tmpfs accounting and the fallback memory watchdog. The
observability test checks session and limit-stop audit events and counters,
prune-removal events and counters, HTTP sign-in failure logs and metrics, and
managed readiness failures. The runtime readiness test checks readiness in
open local development, graceful shutdown readiness and liveness with a live
upload, and cleanup after a rejected upload. The workflow tests also check the
static nginx example settings and docs. The reverse proxy test runs the nginx
HTTPS example with a local sandbox and checks TLS, WebSocket upgrade and
frames, a real 33 MiB upload through the workspace upload endpoint, and
nginx's 413 limit. It needs nginx and the local container image. Outside CI,
the integration test is skipped when nginx is missing and fails with a setup
message when the image is missing.

`bun run dev` runs `scripts/setup-rootfs.sh` first. It downloads a small Alpine
Linux root filesystem (about 3 MB), installs Python 3, Node.js and npm with
`apk`, and puts the result in `.runtime/rootfs` (about 115 MB on disk). The
script is safe to run again: it skips work that is already done and rebuilds
the root filesystem if an earlier setup did not finish. `bun run
start` starts the server without the download step and expects that folder to
exist. The build writes the page to `dist/`.

Local sign-in comes from `.env` in the project root. Copy `.env.example` and
set `TERMINAL_ALLOWED_EMAILS`, `TERMINAL_SIGN_IN_CODE` and
`TERMINAL_SESSION_SECRET`. For a local demo, set `TERMINAL_ALLOWED_EMAILS` to
`dev@local.test` only, use a random `TERMINAL_SIGN_IN_CODE` and leave
`TERMINAL_LOCAL_OPEN` unset so sign-in is required; `dev@local.test` is only a
demo account and does not need to exist. Set `TERMINAL_HOST=127.0.0.1` for
loopback-only access; removing it keeps the all-interfaces `0.0.0.0` default
when sign-in is required, so another machine or a preview proxy can reach the
sign-in page. Set `TERMINAL_METRICS_TOKEN` to make `/api/metrics` require the
bearer token from `.env`. Do not commit `.env`. Generate values with
`openssl rand -hex 16` for the sign-in code and `openssl rand -hex 32` for
secrets and tokens. Without an allowlist and sign-in code, the local runtime
opens as `local@dev.local` on loopback. The managed runtime and production
(`NODE_ENV=production`) stay locked and show a setup message when sign-in is
not configured. Change the allowlist values before any shared use. To test
GitHub sign-in locally, create a GitHub OAuth App with the callback URL
`http://127.0.0.1:3000/api/auth/github/callback`, then set
`GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` and
`TERMINAL_PUBLIC_URL=http://127.0.0.1:3000`. When GitHub OAuth is configured,
it takes priority over the local shared code.

## How it works

- `src/client/main.tsx` — app shell: signed-in account, session status, upload,
  download, reset/delete, new session and sign out. `src/client/sign-in.tsx`
  shows a "Sign in with GitHub" button when GitHub OAuth is configured, the
  local development email and code form, or the setup message.
  `src/client/terminal-connection.ts` owns the xterm.js terminal and WebSocket,
  sends keystrokes and window size, and writes binary frames to the screen.
- `src/server/index.ts` — Bun HTTP and WebSocket server. It serves the built
  page, wires the auth routes, checks the allowlist cookie on protected routes
  (or uses the open local account on the local runtime), issues a signed token
  for `/ws`, applies HTTP rate limits, and routes `/ws` to the session manager.
  A reverse proxy or preview proxy can rewrite the `Host` header, so the
  token, not the `Host` header, proves the WebSocket is same-site. It also
  serves the upload, download and usage endpoints.
- `src/server/auth-routes.ts` — `/api/auth/*` route dispatch, local
  shared-code sign-in, sign-out, and `/api/auth/me`. It delegates GitHub OAuth
  start and callback handling to `github-sign-in.ts`.
- `src/server/github-sign-in.ts` — GitHub OAuth start and callback flow. It
  sets and clears the OAuth state cookie, redirects to GitHub and to friendly
  `/?auth_error=...` pages, checks the allowlist, records failures, resets
  sign-in limits, tears down an old session on re-sign-in, and issues cookies.
- `src/server/auth-flow.ts` — shared sign-in helpers used by both GitHub OAuth
  and shared-code sign-in: completion cookie issue, session teardown, failure
  auditing, rate-limit record/reset helpers, and the current-user check.
- `src/server/auth.ts` — allowlist sign-in. It checks allowlist emails,
  signs and verifies the `ct_user` cookie, checks the local shared sign-in code
  in constant time, and turns each email into a stable workspace ID. It uses
  the single `GitHubOAuth` instance for GitHub readiness and state signing.
- `src/server/github-oauth.ts` — GitHub OAuth client and state owner. It decides
  whether GitHub OAuth is configured, signs and verifies the short-lived OAuth
  state, builds the authorize URL, exchanges the one-time code on the server,
  and reads the verified email list from GitHub. Client secrets and access
  tokens never reach the browser.
- `src/server/http.ts`, `src/server/crypto.ts`, `src/server/log.ts`,
  `src/server/email.ts` — small shared helpers for JSON/redirect/cookie
  responses, small JSON request bodies, constant-time token comparison, error
  logging, and email normalization.
- `src/server/upload.ts` — checks upload requests: file count, names, sizes,
  workspace limits, and safe writes into the live `/root` folder.
- `src/server/archive.ts` — builds the workspace zip with the same size limits
  and skips unsafe names, non-UTF-8 names and symlinks.
- `src/server/session.ts` — one sandbox per session ID. It calls the sandbox
  runtime to start and stop a sandbox, passes input/output and resize, applies
  time, output and abuse limits, and waits for stop and workspace save work
  when sessions end. When the server starts, it asks the runtime to save and
  remove leftover sandboxes from an earlier run when the backend supports it.
- `src/server/runtime.ts` — the `ContainerRuntime` interface for sandbox start,
  input/output, resize and stop, the `ContainerSession` handle type, and the
  `createContainerRuntime()` picker. `CONTAINER_RUNTIME` selects the backend and
  defaults to `local`.
- `src/server/local-runtime.ts` — the local development runtime. It uses
  Linux namespaces, gives each session a private writable tmpfs layer over a
  shared read-only base image, saves and restores workspaces, and starts and
  stops the local shell process.
- `src/server/sandbox-limits.ts` — the process, memory, CPU, disk and entry
  limits for one local sandbox. `scripts/container-enter.sh` applies them with
  kernel limits and a tmpfs mount, and the host watchdogs add total memory and
  CPU caps when cgroups are not usable.
- `src/server/sandbox-cgroup.ts` — creates one cgroup v2 child per local
  sandbox with total `memory.max` and `cpu.max` caps when the host lets the
  server write cgroups, and reports whether each cgroup cap is active.
- `src/server/sandbox-cpu.ts` — reads total CPU use from the sandbox cgroup
  when available. Without a CPU cgroup, it watches the sandbox host process
  tree, kills the busiest processes when their combined rate passes one CPU and
  stops the sandbox at the total CPU time cap.
- `src/server/sandbox-memory.ts` — reads total host RSS for the sandbox process
  tree and the used space of its tmpfs mounts. Without a memory cgroup, it
  kills the largest processes when the total passes the memory cap.
- `src/server/session-config.ts` — the global live session limit from
  `TERMINAL_MAX_SESSIONS`.
- `src/server/e2b-runtime.ts` — the managed sandbox runtime. It uses the E2B
  sandbox API with `E2B_API_KEY`, creates sandboxes with no internet access and
  no public traffic, streams PTY input/output, resizes the terminal, saves and
  restores workspaces and kills the sandbox on stop. The local runtime stays
  the default for development.
- `src/server/managed-workspace.ts` — file operations for a live managed
  sandbox through the E2B files API. It shares the upload target checks and
  zip checks, measures `/root`, and copies snapshots to and from the local
  workspace store.
- `src/server/limits.ts` — per-account and per-IP live session limits, start
  rate limits, sign-in failure limits, HTTP API rate limits, plus client IP
  selection. These counts live in `.limits/state.json` in the workspace store
  under the workspace lock, so a restart keeps its limits.
- `src/server/audit.ts` — JSON-line audit events for sessions, limit stops,
  workspace prune removals and sign-in failures.
- `src/server/metrics.ts` — in-memory counters for the same events, served at
  `/api/metrics`.
- `src/server/workspace.ts` — saves and restores the files in `/root` for each
  account workspace, enforces the workspace limits, and deletes old saved
  workspaces.
- `src/server/workspace-lock.ts` — one lock per workspace ID and workspace
  store folder. It uses an in-process queue plus a lock entry inside the store.
  Upload, download, usage, stop/save, cleanup and prune work for the same
  workspace run one at a time. The lock entry also guards against a leftover
  process after a restart. Work for other workspaces does not wait.
- `src/server/workspace-store.ts` — picks the saved workspace folder. Run one
  app server instance on that folder.
- `src/server/container.ts` — low-level local helpers: builds the `unshare`
  command, tracks instance folders, and stops stale launchers.
- `scripts/setup-rootfs.sh` — downloads the base image, installs `python3`,
  `nodejs` and `npm` into it, adds the shared jitless Node wrapper, and writes
  the sample programs `hello.py` and `hello.js`. The install runs in a user
  namespace, so it needs no root access on the host.
- `scripts/container-enter.sh` — runs inside the new namespaces. It mounts
  the shared read-only base image with a limited tmpfs writable layer (or a
  full tmpfs copy when overlayfs is unavailable), applies the kernel limits,
  mounts a private `/proc`, `/dev` entries and `/dev/pts`, enters the chroot,
  and starts the shell in its own session with a controlling terminal. It
  copies `/root` back out when the shell exits.

### Why namespaces instead of Docker

The local runtime does not need Docker or root access, so it can run on a
host where Docker is not installed or the server user has no root access.
Each container is built from Linux namespaces, the same kernel features
Docker uses:

- user namespace: the shell is "root" only inside its own namespace
- mount namespace and chroot: a private view of the Alpine filesystem; host
  files are not visible, and PID 1 stays in the chroot so `/proc/1/root` cannot
  reach host files
- PID namespace: the shell cannot see host processes
- network namespace: loopback only, no outside network
- UTS and IPC namespaces: separate hostname and message queues
- each session sees only its own terminal device in `/dev/pts`, not the
  terminal devices of other sessions

### Limits and what they do not cover

The server enforces these limits:

- A session stops 15 minutes after it starts.
- A session stops 60 seconds after the browser disconnects. Buffered output
  for that session is dropped at the timeout. A reconnect at or after the
  timeout is refused, so reload the page to start a new session.
- A pending sandbox start stops after 60 seconds if it is not ready. It releases its slot at once and stops any sandbox that finishes later.
- A session stops when its total output passes 64 MB. Output sent before the session is ready counts toward this limit.
- On server shutdown, the server rejects new terminal connections, cancels pending starts, and waits up to 70 seconds for active and starting sessions to stop and save files. If that deadline is reached, it logs an error and exits with status 1.
- The server allows 10 live sessions at once by default. Set
  `TERMINAL_MAX_SESSIONS` to a positive whole number to change this.
- One signed-in email can have 1 live session, and one IP address can have 2
  live sessions.
- One signed-in email can start 10 sessions per 10 minutes, and one IP address
  can start 20 sessions per 10 minutes.
- Sign-in failures are limited to 5 per email and 10 per IP address in 10
  minutes.
- Signed-in HTTP API requests are limited to 60 per account and 120 per IP
  address in 60 seconds.
- The shared limit store keeps live session slots, start counts, sign-in
  failures and API request counts in `<workspace store>/.limits/state.json`,
  and every change runs under the store lock. A live slot left by a server on
  the same host is cleared at once after the process stops. A slot from
  another host expires after 16 minutes without a check-in from its server.
  Limit sharing does not make live terminal sessions or WebSocket tokens work
  across server processes; run one server instance per deployment.
- The app requires sign-in with an email allowlist and GitHub OAuth on the
  managed runtime and in production. There is no public anonymous access.
  Local development outside production can use the shared sign-in code, or
  run open. See "Sign-in allowlist" below.

Each local sandbox also has its own resource limits. Kernel limits and tmpfs
caps are hard caps. Memory and CPU use one cgroup v2 cap per sandbox when
available, or host watchdogs when not:

- Processes and threads: 64 per sandbox. `RLIMIT_NPROC` is counted for each
  sandbox user namespace, so one sandbox cannot block forks in another. A fork
  past the limit fails with a resource error, and the shell can exit.
- Memory: 512 MB total for one sandbox, including writable tmpfs pages. With
  cgroup v2, the server creates one cgroup per sandbox with `memory.max=512M`,
  `memory.swap.max=0` and `memory.oom.group=1`, so all processes and tmpfs
  pages together cannot pass 512 MB. When the total reaches the cap, the
  kernel OOM killer stops every process in the sandbox and the session stops
  with the memory limit message. Because the whole sandbox stops at once, the
  wrapper cannot copy `/root` first, so the message says the files could not
  be saved.
  Without a usable memory cgroup, a host watchdog every 50 ms sums host RSS
  for the sandbox process tree and the used space of its tmpfs mounts. When
  the total passes 512 MB, it kills the largest processes until the total is
  under the cap. If the tmpfs alone passes the cap, it kills every sandbox
  process. Like any polling fallback, memory can pass the cap briefly between
  checks.
- Each process also has `RLIMIT_AS=512M`, which caps its virtual address space.
  A large allocation fails with `MemoryError` or `ENOMEM` and the session can
  continue. The Node.js wrapper runs Node in jitless mode so it fits under
  this cap. The watchdog counts process memory across all processes together,
  so many small processes cannot pass the total cap.
- Disk: 256 MB and 20,000 entries for files added or changed in one sandbox.
  The writable layer is a tmpfs with `size=256M,nr_inodes=20000`, so writes
  fail with `ENOSPC` when it is full. The shared base image is mounted
  read-only below this layer, so it does not use each sandbox's 256 MB or
  20,000 entries. The limit covers all writable files in the sandbox,
  including `/root` and `/tmp`. The tmpfs uses memory while the sandbox runs,
  and its pages count toward the 512 MB total in both the cgroup cap and the
  fallback watchdog.
- Total CPU cap: one CPU core and 60 seconds of total CPU time for one sandbox.
  With cgroup v2 CPU control, `cpu.max=100000 100000` limits the whole sandbox
  to one core and the server checks `cpu.stat` for total use. Without a usable
  CPU cgroup, a host watchdog sums CPU time for the sandbox process tree, kills
  the busiest processes when their combined rate passes one core, and stops the
  sandbox when total CPU time reaches 60 seconds. Each process also keeps
  `RLIMIT_CPU=60` seconds as a backstop. Each file can be at most 10 MB, and
  core dumps are off.

A deliberate shell exit writes an explicit-exit marker, so it keeps the generic
exit message even when a disk or process limit is active. The interactive
shell uses an EXIT trap for `exit`, `command exit`, EOF (Ctrl-D), and removing
or changing aliases. Non-interactive shells do not read `ENV`, so `/bin/sh`
wraps `-c` command forms, including combined flags such as `-ec`, script files,
and stdin scripts such as `sh -s` or `sh < script.sh`. It loads an `exit` alias
and a `command` alias that write the marker, so `command exit N` also writes
it; script failures and limit hits stay unmarked for the probes. This covers
a shell replaced with `exec`, such as `exec /bin/sh -ec 'exit 2'` or
`exec /bin/sh script.sh`. A program started with `exec` that exits without a
shell exit builtin, such as `exec false`, still stays classified by the active
limit probes. Non-interactive `/bin/ash` and direct `/bin/busybox sh` calls
still skip the wrapper marker. A non-interactive script can also skip it with
`unalias exit` or `unalias command`. An `exit` in a subshell writes the marker
before the main shell exits, so a later limit hit can look deliberate.

The base image is stored once on host disk (about 115 MB) and mounted as a
shared read-only lower layer when overlayfs is allowed in the sandbox user
namespace. Each sandbox then keeps only its own writable changes in its tmpfs,
so idle sessions do not each copy the image into RAM. In a local check, 10
idle sessions added about 6 MB of available memory in total, not counting the
shared base image page cache. If overlayfs is not available in the user
namespace, the launcher falls back to copying the whole base image into each
sandbox tmpfs, which uses about 115 MB of RAM per session (about 1.15 GB at
the default 10-session limit).

When the kernel rejects an operation, the command gets the error and the
session keeps running unless the shell exits. When a limit ends the shell, the
client shows the clear stop message for that limit. The server still tries to
save `/root` if it is within the saved workspace limits. The writable tmpfs
layer is removed when the sandbox stops; the container copies `/root` to the
host before a normal exit and waits for a running upload first, and a forced
stop saves `/root` while the sandbox is alive.
These limits guard against mistakes and simple abuse. They do not make a
hardened sandbox.

## Public hosting

The app supports hosting as a long-running Bun process, though this repository
does not deploy it. It has allowlist sign-in, abuse limits and two sandbox
backends behind one interface: the local development runtime and the managed
E2B runtime. [DEPLOY.md](DEPLOY.md) covers the production image and settings.

### Sandbox interface

Sandbox lifecycle and terminal I/O are behind `ContainerRuntime` in
`src/server/runtime.ts`. The session manager does not call `unshare`,
`Bun.spawn`, the E2B SDK or local instance files directly. It uses these
methods:

- `ready()` — can the backend start a sandbox now?
- `start(options)` — start a sandbox with its output and exit callbacks
  attached. `options` includes the session and workspace IDs, terminal size
  and lifetime. It returns a `ContainerSession` with `write()` for input,
  `resize()`, `stop()`, `homeDir` and an optional `workspace` handle.
- `homeDir` — local home folder on the local backend, or `null` on the
  managed backend.
- `workspace` — file upload, zip download and usage methods for a live
  sandbox with no local home folder. The managed backend uses this handle.
- `stop()` on the handle — stop the sandbox. Both backends save workspace
  files before the sandbox is removed. It is safe to call more than once and
  returns the same result.
- `reset()` — remove sandboxes left by an earlier server run. The local
  backend saves and removes its leftover containers. The managed backend lists
  and kills every E2B sandbox tagged `app=coding-terminal`, then fails startup
  if any tagged sandbox cannot be reclaimed.
- `preflight()` (optional) — proves the backend can start a sandbox before the
  server listens. The managed backend creates a short-lived probe sandbox from
  the configured template, checks the files API, `/root`, a root PTY and
  sandbox lifetime extension, and checks these required tools: `/bin/sh`,
  `/bin/bash`, `chmod`, `ln`, `readlink`, `python3`. Then it kills the probe.
  A missing template or missing required tool fails startup with a clear
  error.
- `savedHomeDir(workspaceId)` — local saved folder for workspace downloads,
  or `null` when no saved copy exists.

The sandbox interface has two implementations:

- `LocalContainerRuntime` in `src/server/local-runtime.ts` keeps the
  namespace and chroot path for local development. It is the default.
- `E2BSandboxRuntime` in `src/server/e2b-runtime.ts` is the managed sandbox
  backend. It uses the E2B SDK to start a cloud sandbox, open a
  PTY shell in `/root` as root, send input, stream output, resize, and stop.
  The creator sets `allowInternetAccess: false` and
  `network.allowPublicTraffic: false`, so the sandbox has no outbound internet
  and no public traffic. It needs sign-in to E2B: set `E2B_API_KEY` on the
  server. `E2B_TEMPLATE` selects the sandbox template if set. Each create
  includes 60 seconds of startup headroom plus 60 seconds of stop/save
  headroom. After restore and PTY setup, the runtime resets the sandbox
  timeout to the full session limit plus 60 seconds so the final workspace
  save can finish at the 15 minute boundary. A sandbox left by a server crash
  ends at that extended limit, and the next server start kills any tagged
  sandbox that is still running. On startup, after reclamation, the server
  runs the template preflight check. Startup fails before it listens when the
  configured template cannot start or lacks a required tool.

`createContainerRuntime()` picks the backend from `CONTAINER_RUNTIME`. The
default is `local`. Use `CONTAINER_RUNTIME=managed` (or `e2b`) for the managed
path. Unknown values fail at startup. The local path needs no E2B account.

The managed path uses the same session manager, limits, cookie handling,
WebSocket protocol, upload checks, zip checks and workspace limits as the local
path. Live file upload, zip download and usage use the sandbox files API.
When a managed session stops, the server copies `/root` into the workspace
store with the same snapshot and limit checks as the local path.
The next session for that account restores the saved files into the new
sandbox. A managed workspace with no live session and no saved copy returns a
message to start a session first. Run one server instance for a deployment:
live sessions, upload/download tokens and the WebSocket token key are held in
memory per process, so a second instance cannot see or stop the first
instance's sessions. Sign-in and limits apply to both runtime paths.

### Real E2B tests

`tests/e2b-smoke.test.ts` and `tests/e2b-server.test.ts` are opt-in tests for
the real E2B managed runtime. The server test starts the app in managed mode
and runs a terminal session over WebSocket. The tests are skipped in normal
test runs. See [DEPLOY.md](DEPLOY.md) for where to find the key and template.
The repo includes a versioned template, `coding-terminal:v1`, defined in
`scripts/build-e2b-template.ts`. It uses the pinned `python:3.11.6-bookworm`
image and checks the required tools at build time. Build it with
`E2B_API_KEY` set and:

```sh
bun run e2b:template
```

Set `E2B_TEMPLATE=coding-terminal:v1` for the server and the smoke test, or
leave it unset to use E2B's default `base` template. Set `E2B_API_KEY` (and
optionally `E2B_TEMPLATE`) and run:

```sh
bun run test:e2b
```

The `.github/workflows/e2b-smoke.yml` workflow runs these tests every week and
can be started by hand. It reads the repository secrets `E2B_API_KEY` and
optional `E2B_TEMPLATE`. Each run first checks `E2B_API_KEY` in a small
configure job. When the secret is set, the workflow runs the real E2B smoke
tests and fails if they fail. The workflow skips the smoke tests with a clear
message and a green run when `E2B_API_KEY` is absent, empty, or only
whitespace; no smoke test runs until the secret is set. The message appears in
the job log and the run summary, and the smoke job is shown as skipped. A
manual run without the secret gets the same clear skip with a warning notice.
Without `E2B_TEMPLATE`, the tests use E2B's default `base` template. Set the
`E2B_TEMPLATE` secret to `coding-terminal:v1` (after building it in the same
project), or to another template name from the same project, to run the
workflow against that template. Confirm a custom template with a manual
workflow run in GitHub. The workflow also builds the production image, starts
it in production mode with a named volume, and runs a real managed terminal
session through the browser API. It checks the command output, the saved
`/root` file and session cleanup. To run the image session check by hand,
build the image as `coding-terminal:e2b-smoke` and run
`bun run scripts/e2b-image-smoke.ts coding-terminal:e2b-smoke` with
`E2B_API_KEY` set.

The runtime test creates real E2B sandboxes and checks that outbound network
access is blocked, file upload and zip download work, a saved workspace
restores in a new sandbox, a sandbox left by a simulated server crash ends
at its timeout without changing the last saved workspace, and `reset()`
reclaims a tagged orphan sandbox. The server test signs in, opens a terminal
over WebSocket, runs a shell command, checks the output, ends the session, and
checks the saved file and cleanup. The tests kill every sandbox they create
when they exit. `E2B_SMOKE_CRASH_TIMEOUT_MS` sets the crash session timeout
(default `60000`, minimum `10000`). The sandbox lives that long plus the
60 second stop/save headroom, and the test waits for it to end.

### Sign-in allowlist

Production sign-in uses GitHub OAuth and an email allowlist. Create a GitHub
OAuth App under **GitHub → Settings → Developer settings → OAuth Apps → New
OAuth App**. Set the **Authorization callback URL** to
`https://<your-host>/api/auth/github/callback` and the homepage URL to your
terminal URL. Set these environment variables in `.env` (or in the server
environment):

- `TERMINAL_HOST` — bind address for the server. When local development is
  open on the local runtime, the default is `127.0.0.1` (loopback only). Set a
  non-loopback address, such as `0.0.0.0`, only as an explicit override when
  you mean to allow access from other machines. On a closed server the
  default is `0.0.0.0`.
- `PORT` — port for the HTTP server. The default is `3000`. Must be a whole
  number from `1` to `65535`.
- `TERMINAL_ALLOWED_EMAILS` — comma-separated email addresses that may sign
  in. Matching ignores case and surrounding spaces. The GitHub account must
  have one of these addresses as a verified email.
- `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` — client values
  from the GitHub OAuth App. Keep the client secret private. These are
  required when `NODE_ENV=production`; the shared code is not accepted there.
- `TERMINAL_PUBLIC_URL` — public base URL used to build the OAuth callback URL,
  for example `https://terminal.example.com`. On Render,
  `RENDER_EXTERNAL_URL` is used when this is unset. When both are unset, the
  request origin is used. It must match the GitHub OAuth App callback URL.
- `TERMINAL_SIGN_IN_CODE` — shared sign-in code for local development only.
  Use a long random value. It is disabled when `NODE_ENV=production` or when
  GitHub OAuth is configured. Local development and tests use it when GitHub
  OAuth is not configured.
- `TERMINAL_SESSION_SECRET` — secret that signs the `ct_user` cookie and OAuth
  state. Keep it stable across restarts and use a long random value on a shared
  server. If it is not set, the server warns at startup when sign-in is
  required, makes a random secret, and all users must sign in again after a
  restart.
- `TERMINAL_LOCAL_OPEN` — set to `1` to open local development on the local
  runtime without sign-in, even when allowlist values are set. It is ignored
  on the managed runtime and in production.
- `TERMINAL_MAX_SESSIONS` — maximum live sessions on the whole server. The
  default is `10`. Must be a positive whole number.
- `TERMINAL_WORKSPACES_DIR` — folder for the persistent workspace store. Use
  one server instance for this folder. A managed server takes a lock in this
  folder before startup cleanup and refuses to start while another live server
  holds it. The default is `.runtime/workspaces` under the project.
- `TERMINAL_AUDIT_LOG` — optional file for audit events, one JSON object per
  line. When it is not set, or set to `-`, audit events go to stdout.

See `.env.example` for the template. For a local demo, copy it to `.env` and
use only `dev@local.test` in `TERMINAL_ALLOWED_EMAILS`, with a random
`TERMINAL_SIGN_IN_CODE` and `TERMINAL_SESSION_SECRET`. Leave
`TERMINAL_LOCAL_OPEN` unset so sign-in is required. Set
`TERMINAL_METRICS_TOKEN` to protect `/api/metrics`. Set
`TERMINAL_HOST=127.0.0.1` for loopback-only use; removing it keeps the
`0.0.0.0` default when sign-in is required. No real secrets or accounts are
included in this repository. Change these local values before any shared use.

Local development is open when the local runtime has no sign-in configured
(and is not in production), or when `TERMINAL_LOCAL_OPEN=1`. The open terminal
uses the fixed local account `local@dev.local`, so per-user limits and saved
files still work. When it is open, the server listens on `127.0.0.1` by
default so other machines cannot reach the terminal. It warns when open local
development listens on a non-loopback address because `TERMINAL_HOST` is set.
The managed runtime and production always require sign-in and refuse to open,
even with `TERMINAL_LOCAL_OPEN=1`.

The page shows **Sign in with GitHub** when GitHub OAuth is configured.
`GET /api/auth/github/start` sets a signed, HttpOnly `ct_oauth_state` cookie for
10 minutes and redirects to GitHub. GitHub redirects back to
`GET /api/auth/github/callback` with a one-time code. The server checks the
state cookie, exchanges the code on the server, reads the verified email list
from GitHub, and checks the allowlist. Every verified email on the account is
checked against the allowlist; when several match, the verified primary email
is preferred. Unverified or unlisted emails are refused. On success the
callback clears the state cookie, creates a signed
HttpOnly `SameSite=Lax` `ct_user` cookie for 7 days and a fresh HttpOnly
`ct_session` cookie, and redirects to `/`. The callback accepts only state
values that match the cookie, carry a valid signature, and have not expired.
The state cookie is cleared on every callback, so a callback cannot be replayed.

For local development, the page shows an email and code form when GitHub OAuth
is not configured and `TERMINAL_SIGN_IN_CODE` is set. `POST /api/auth/sign-in`
with JSON `{ "email": "...", "code": "..." }` sets the same cookies. Wrong
email or code gets the same error message, after a constant-time check. In
production or when GitHub OAuth is configured, this endpoint refuses the
shared code. `GET /api/auth/me` reports whether the caller is signed in and
which sign-in methods are enabled. `POST /api/auth/sign-out` ends the live
session for that browser and clears the cookies. Removing an email from the
allowlist invalidates existing cookies for that email.

GitHub OAuth failures redirect to `/?auth_error=<code>`, and the page shows a
short message. Sign-in failures count toward the same limits for OAuth start
and callback and for the local shared code: 5 failures per email and 10 per IP
address in 10 minutes. Repeated OAuth start requests are also blocked per IP.

All terminal and API routes (`/ws`, `/api/session`, `/api/session/end`, upload,
download, usage, reset and delete) require the allowlist cookie, except in open
local development where they use `local@dev.local`. Signing in again in the same browser ends
its old session and starts a fresh session cookie. Each email has a stable
workspace ID derived from the email, so clearing cookies or using another
browser does not give a different saved workspace.

GitHub sign-in proves control of a verified GitHub email; it is not a full
account system. It has no separate passwords or password reset. Keep the OAuth
client secret, local shared code and session secret out of commits, rotate
them if they leak, and use one GitHub OAuth App for each deployed callback URL.

### Per-user and per-IP limits

These limits are checked when a signed-in account asks to start a new
sandbox. A WebSocket reconnect to a live session does not count as a new
start. Each allowed start attempt counts toward the start window, even if the
runtime then fails to start.

- Live sessions per signed-in email: 1.
- Live sessions per IP address: 2.
- New session starts per signed-in email: 10 in 10 minutes.
- New session starts per IP address: 20 in 10 minutes.
- Sign-in failures per email: 5 in 10 minutes.
- Sign-in failures per IP address: 10 in 10 minutes. These apply to GitHub
  OAuth start and callback attempts and to local shared-code attempts.
- Signed-in API requests per account: 60 in 60 seconds.
- Signed-in API requests per IP address: 120 in 60 seconds.
- Global live sessions: 10 by default. Set `TERMINAL_MAX_SESSIONS` to change it.
- Windows: a session ends after 15 minutes; a disconnected browser keeps its
  container for 60 seconds. The page reconnects automatically during that
  time and shows a Reconnect button for an immediate retry. On reconnect, the
  server sends up to 1 MB of terminal output produced after it saw the browser
  disconnect or after a send failed. If more output was produced, older output
  is dropped and the page shows a short notice. Output produced during a
  silent network drop before the server sees the drop can be missing. A
  reconnect that arrives at or after the 60 second timeout is refused and
  cannot receive the buffered output. Reload the page to start a new session.

A user is the signed-in email from the `ct_user` cookie. In open local
development the user is `local@dev.local`. A browser cannot get a new user
identity by clearing cookies, because sign-in needs an allowlisted email.
Multiple browsers signed in as the same email share the per-user limits and
saved workspace. The per-IP limit uses the socket address by default.
Behind a trusted reverse proxy, set `TRUST_PROXY=1` to use the first address
in `X-Forwarded-For`. Do not set it when clients can send their own
`X-Forwarded-For` header. The nginx example at
`deploy/nginx/coding-terminal.conf` replaces any client `X-Forwarded-For`
value with the real client address, so it is safe to use with
`TRUST_PROXY=1`. These limits are abuse guards, not a hardened sandbox.

The constants and messages live in `src/server/limits.ts` and
`src/server/sandbox-limits.ts`, and `/api/health` reports the runtime name,
bind address, sign-in configuration state, whether the workspace store can
write and replace files (`workspaceStoreReady`), limit values, CPU limits and
local memory and CPU quota modes (`cgroup` or `per-process`). `/api/health`
is a liveness check and stays HTTP 200 during graceful shutdown. `/api/ready`
returns HTTP 200 with `"ready": true` when the server can serve users. In
managed mode, production startup refuses to listen when `E2B_API_KEY` is
missing or rejected, so a missing-key `/api/health` response is reachable only
with the test-only startup skip. `/api/ready` returns HTTP 503 with
`"ready": false` when the runtime is not ready, the
workspace store is not writable, sign-in is required but not configured, or
the server is shutting down (`shuttingDown: true`). The Docker health check
uses `/api/ready`.

### Audit logs and metrics

Operators can diagnose abuse and capacity from audit events and counters:

- Audit events are JSON lines with a `time`, `pid` and `event` field. They
  record `session.started`, `session.ended`, `session.start_rejected`,
  `session.start_failed`, `session.start_cancelled`, `limit.stopped`,
  `workspace.pruned`, `workspace.reset`, `workspace.deleted` and
  `sign_in.failed`. Session and sign-in events include
  the account email and client IP. They never include the sign-in code, OAuth
  tokens, client secret, cookies, terminal tokens or file contents. Set `TERMINAL_AUDIT_LOG` to write
  to a file, or leave it unset to write to stdout. The server creates the log
  folder when it is missing.
- `/api/metrics` returns JSON counters for one server process. It reports
  active and starting sessions, the session limit, starts and ends by reason,
  rejected starts by reason, limit stops by kind (`process`, `memory`, `cpu`,
  `disk`, `output`, `pending-output`, `start-timeout` and `session-time`),
  workspace prune removals by reason with bytes removed, workspace resets and
  deletes with bytes removed, and sign-in failures by reason.
  Counters have fixed labels and do not include emails or IPs. Like
  `/api/health`, this route needs no cookie. When `TERMINAL_METRICS_TOKEN` is
  unset, anyone who can reach the server can read `/api/metrics`. Set it to a
  long random value to require `Authorization: Bearer <token>`; requests with
  no token or a wrong token get 401. Keep the route behind the reverse proxy
  as well.

The audit events are built in `src/server/audit.ts` and the counters live in
`src/server/metrics.ts`. A server restart starts the counters again at zero.

## Tools inside the container

The local runtime image includes Python 3 (`python3`), Node.js (`node`) and
`npm`, plus BusyBox tools: a POSIX shell (`sh`), `vi`, `awk`, `sed`, `grep`,
`sort`, `find`, `tar`, `wget`, and common file tools. It does not include
compilers. `pip` is not installed, and `npm install` cannot download packages
because the container has no network. The local runtime welcome text lists
the main tools, shows two small sample programs saved in `/root`: `hello.py`
(run it with `python3 hello.py`) and `hello.js` (run it with `node hello.js`),
and notes which files are saved for the next session. The managed runtime uses
the E2B template instead; see [DEPLOY.md](DEPLOY.md) for its tools. To add more
local tools, extend `scripts/setup-rootfs.sh`.

## Saved workspaces

Files in `/root` (the home folder where the shell starts) are saved when a
session ends. The next session for the same signed-in email gets those files
back. This covers a shell exit, the 15 minute limit, the disconnect timeout,
the "New session" button, the output limit, and a server shutdown or restart.
If the server crashes, the next start saves the leftover `/root` folders the
same way. Files in other folders, such as `/tmp` and `/etc`, are not saved.

Each email maps to a stable workspace ID. The server recomputes it from the
signed-in email on each request; no workspace cookie is needed. A different
email gets a separate workspace. In the local runtime, a new workspace starts
with the sample programs; in the managed runtime, it starts with the
template's `/root` files. Clearing cookies
does not change the workspace as long as you sign in with the same email.
Hidden files in `/root` are saved too. A file you delete in one session stays
deleted in the next session. A save replaces the old copy in one step and
keeps a backup during the swap, so a failed save or a crash leaves a complete
copy behind.

Limits for one saved workspace:

- Up to 32 MB in total, including hidden files.
- Up to 1,000 files and folders.
- Each file can be at most 10 MB. The container's `ulimit -f` limit enforces
  this while commands run, and the save check enforces it too.

When `/root` is over a limit at session end, the changes from that session are
not saved. The earlier saved copy stays. The terminal shows a message that the
files were not saved. Delete files before the session ends to get under the
limit.

The terminal page shows the current `/root` size, file count, largest file and
the limits. It refreshes this from `GET /api/workspace/usage` every 5 seconds.
That route needs the same signed-in cookies and token as upload and download.
When usage reaches 80% of a limit, the page warns that files in `/root` must be
deleted before the session ends. When a limit is passed, it warns that the
session will not be saved.

Saved workspaces work for both the local and managed runtimes. The managed
runtime copies `/root` from the sandbox into the server workspace store on
stop, then copies the saved tree into the new sandbox at the next start. A
managed sandbox left by a server crash ends at its time limit; the last saved
snapshot stays in the store.

The server keeps up to 64 saved workspaces and 256 MB in total. When it needs
space, it deletes the oldest saved workspace. It also deletes saved workspaces
that have not been saved for 30 days and leftover temporary save folders.
Cleanup runs at startup, after each save, and once an hour. To change these
limits, edit the constants in `src/server/workspace.ts` and the welcome text
in `scripts/setup-rootfs.sh`.

### Reset and delete saved workspaces

The workspace panel on the page has two actions:

- **Reset workspace** removes all files and folders in `/root` of a live
  session and replaces the saved copy with an empty one. The session stays
  open. A later session starts with an empty `/root`, not the local runtime
  base sample files. Reset is refused with 409 while a session is starting or
  ending, or
  while an upload is in progress.
- **Delete workspace** removes the saved workspace folder, its files and
  leftover temporary or backup folders for that workspace. The button is
  enabled after the session ends. The endpoint is refused with 409 while a
  session is live, starting or ending, or while an upload is in progress. When
  there is no saved workspace, it succeeds and reports `deleted: false`. The
  next session starts with the base sample files again in the local runtime,
  or with the template's `/root` files in the managed runtime. This action
  cannot be undone.

Both actions call `POST /api/workspace/reset` or `POST /api/workspace/delete`
with the signed-in cookies and the `X-Terminal-Token` header. They count toward
the same per-user and per-IP request limits as upload and download. A reset
records `workspace.reset` and adds a reset counter. A delete records
`workspace.deleted` and adds a delete counter only when a saved workspace is
removed. A no-op delete returns `deleted: false` with `bytesRemoved: 0` and
adds no audit event or counter.

On a host where the server can write cgroup v2, it creates a `coding-terminal`
folder in the cgroup mount and a child cgroup for each sandbox. Set
`TERMINAL_SANDBOX_CGROUP_DIR` to an empty delegated cgroup folder to use a
different location. When the server cannot write cgroups, local sandboxes use
`RLIMIT_AS` plus the host memory watchdog for memory, and the host CPU
watchdog for CPU. `/api/health` reports `sandboxMemoryQuota` and
`sandboxCpuQuota` as `cgroup` or `per-process` for the latest local sandbox,
and reports `sandboxMaxCpuSeconds` and `sandboxMaxCpuPercent`, so operators
can see which limits are active. Each `ready` session status message reports
the modes for that sandbox. A single fallback sandbox updates `/api/health`
until a later sandbox uses cgroups again. Set
`TERMINAL_DISABLE_SANDBOX_CGROUPS=1` to make the server ignore cgroups and use
the host watchdogs. For tests, set `TERMINAL_TEST_SANDBOX_CPU_SECONDS` to
lower the total CPU time cap. Set
`TERMINAL_TEST_SANDBOX_MEMORY_CGROUP_FAIL_ONCE=1` to make the first sandbox
use the memory fallback. Set `TERMINAL_TEST_SANDBOX_CPU_CGROUP_FAIL_ONCE=1`
to make the first sandbox use the CPU fallback. Set
`TERMINAL_TEST_SANDBOX_FAIL_AFTER_QUOTA=1` to make a local sandbox start fail
after quota creation. Set `TERMINAL_TEST_SANDBOX_PAUSE_AFTER_QUOTA=1` to make
a local sandbox start wait after quota creation until it is cancelled. Set
`TERMINAL_TEST_SANDBOX_PAUSE_AFTER_ATTACH=1` to make a local sandbox start
wait after the process is attached to its cgroup until it is cancelled. Set `TERMINAL_TEST_REQUIRE_SANDBOX_CGROUP=1` to make the real cgroup tests fail
instead of skip when cgroup mode is unavailable. `TERMINAL_TEST_SKIP_E2B_RESET=1`
skips managed startup reclamation and the template check only when
`NODE_ENV=test`. The server then logs:
`WARNING: TERMINAL_TEST_SKIP_E2B_RESET=1 skipped the managed startup E2B sandbox reclamation and template check because NODE_ENV=test. Never set this flag in a deployment.`
With any other `NODE_ENV` (for example `production`), the flag has no effect
and both startup checks run. In production, a missing or rejected
`E2B_API_KEY` stops startup before the server listens. The container smoke
test sets `NODE_ENV=test` and
`TERMINAL_TEST_SKIP_E2B_RESET=1` because its fake E2B key cannot pass real E2B
startup checks. All test-only environment settings live in
`src/server/test-hooks.ts`. The end-to-end tests use these settings
and the cgroup switch to test the fallback paths, the CPU limit stop message,
and the saved `/root` files. On a Linux host that can
write cgroup v2 with the memory and CPU controllers, the real cgroup tests
also run memory, CPU bandwidth, and total CPU time enforcement checks. The CPU
bandwidth test also needs at least two CPUs. Other hosts skip those tests.

Set `TERMINAL_WORKSPACES_DIR` to choose the workspace store for the server
instance. Run one app server instance per deployment. Live sessions,
upload/download tokens and the WebSocket signing key are kept in memory in one
process, so a second instance cannot share them.

Lock entries live in a `.locks` folder inside the store. Each lock is a folder
with one owner file named by a unique token, so a stale lock can be removed
without deleting a live lock. A stale lock from a stopped process on the same
host is removed. A lock on another host expires 15 minutes after it was
created. A managed server takes a renewable `server-instance` lease before
startup E2B cleanup. It sends a heartbeat every 2 seconds and the lease
becomes stale after 10 seconds without one. A second server that shares the
store fails to start while the lease is live, so it cannot kill live
sandboxes. A lease left by a crashed process is reclaimed at once on the same
host, or after 10 seconds on another hostname. This lease only protects
servers that share one workspace store. Always use one server for each E2B
project. The store also keeps leftover instance folders for local recovery.
Tests use two processes against one store only to check the shared limit
store.

## Upload and download files

The top bar has two buttons: **Upload files** and **Download zip**.

**Upload files** sends the files you pick into `/root` of the live container.
The files show up in the shell at once and are saved with the rest of `/root`
when the session ends. Uploads need a connected session. Limits:

- Up to 20 files at once.
- Each file can be at most 10 MB.
- After the upload, `/root` must still be at most 32 MB and 1,000 files and
  folders. The 32 MB limit includes the files that are already there.
- File names must be plain names of at most 255 bytes. They cannot contain
  slashes, backslashes or control characters, and cannot be `.` or `..`.
- An uploaded file can replace an existing regular file. It cannot replace a
  folder, a symlink or a special file.
- A request body over 33 MB is refused. The 33 MB allows 1 MB for the form
  headers around a full 32 MB upload.
- Only one upload runs at a time for each workspace. A second upload in
  progress gets a 409 response, so parallel uploads cannot race the limits.
- Upload, download, usage and stop/save work share one lock for each
  workspace. A download or usage check waits for a running upload to finish,
  so the zip and totals include complete files and no temporary upload files.
  A session stop waits for a running upload too, then saves the uploaded files.
  If the shell exits while an upload is running, the exit snapshot waits for
  the upload to finish; an upload that starts while the session is already
  ending gets a 409 response.

**Download zip** makes `workspace.zip` from the files and folders in `/root`,
including hidden files. It uses the live session files while a session is
running and the saved workspace copy after the session ends. In the local
runtime, before a workspace has saved files, the zip contains the base sample
programs. In the managed runtime, the zip is refused until a session has saved
files. Symbolic links, names with a backslash or control character, and names
that are not valid UTF-8 are left out of the zip. If `/root` is over the 32 MB, 1,000 entry
or 10 MB file limit, or a path is too long to store in a zip entry, the
download is refused with a message.

Both endpoints need a signed-in allowlist cookie, the session cookie and the
signed token from `/api/session` in the `X-Terminal-Token` header. The
workspace comes from the signed-in email. The local runtime writes under
fresh temporary names in `/root` and renames them; the managed runtime stages
the same temporary names with the sandbox files API and renames them there.
An existing symlink or folder with the target name is refused. The server
checks all names and sizes with the same rules on both runtimes; the page
checks are only for quick feedback. After a session ends, both runtimes
download the zip from the saved workspace copy.

## Hosting note

The build output in `dist/` is a static Vite page, but the terminal needs the
Bun server to start sandboxes. Static hosts, serverless platforms and
Cloudflare Workers cannot run this server, so a static copy shows the page but
cannot run a terminal. To host it yourself, run this Bun server on a host that
keeps long-running processes, set `CONTAINER_RUNTIME=managed` with
`E2B_API_KEY`, and set GitHub OAuth credentials (`GITHUB_OAUTH_CLIENT_ID`,
`GITHUB_OAUTH_CLIENT_SECRET`), `TERMINAL_PUBLIC_URL`,
`TERMINAL_SESSION_SECRET` and the allowed emails. The `Dockerfile` and
[DEPLOY.md](DEPLOY.md) cover the image, persistent disk, secrets, host
requirements, and health checks. This repository is source code only; there is
no hosted public demo.

## License

MIT. See [LICENSE](LICENSE).
