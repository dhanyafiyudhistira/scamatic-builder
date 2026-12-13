# SCAMATIC Builder

**SCADA + IOT VISUAL PLATFORM**

Build industrial SCADA screens or direct ThingsBoard IoT dashboards on one shared runtime. The visual editor also exports design templates for WinCC Unified PC.

[Visual walkthrough](#visual-walkthrough) · [Project modes](#project-modes) · [Local setup](#local-setup) · [Runtime deployment](#runtime-deployment) · [Verification](#verification) · [Architecture](#architecture)

## Visual walkthrough

### SCADA Independent

The Mixing-Unit example shows a base schematic with gauges, status indicators, and a control pop-up. The side panels expose assets, data sources, tags, and published history.

![Mixing-Unit SCADA canvas with tanks, pipes, value displays, gauges, and the component palette docked at the left](docs/screenshots/scada-mixing-unit.png)

<details>
<summary>Floating component palette and focused canvas</summary>

![Expanded SCADA component palette floating above the Mixing-Unit schematic](docs/screenshots/scada-floating-components.png)

The floating palette keeps the component choices over the drawing area during placement.

![Mixing-Unit with the Components panel collapsed and the full schematic unobstructed](docs/screenshots/scada-focused-canvas.png)

</details>

### WinCC Unified PC V21

Open **New Project → SCADA Builder → Target → WinCC Unified PC**. Add static text, indicators, numeric displays, gauges, buttons, and the 12 industrial symbols under **Components → Industrial · Grindstone**.

![WinCC Unified design canvas with the industrial Grindstone palette expanded, showing Pump, Valve, Motor, and Tank](docs/screenshots/wincc-grindstone-palette.png)

<details>
<summary>Template workspace and File menu</summary>

![WinCC template workspace with a compact component palette, schematic asset tools, and project properties](docs/screenshots/wincc-template-canvas.png)

Choose **File → Export WinCC package** to download the layout, JavaScript event examples, graphic assets, and Windows generator.

Use **File → Import Node-RED JSON** in a WinCC project, or **File → Send to WinCC Builder** from a SCADA Independent project. Both workflows preview the supported widgets before adding the selection to an editable WinCC draft. Imported references are visible on the widget and are included in the WinCC package as a mapping guide for TIA Portal.

Add **Control Pop-up** from Components to put static widgets behind a launcher. Choose the title, columns, width, and widget order in its properties, then open **Preview** to try the launcher. The WinCC package generates a separate pop-up screen and assigns the launcher event for Unified V21.

![WinCC File menu showing Preview and Export WinCC package for Unified V21](docs/screenshots/wincc-export-menu.png)

</details>

## Project modes

| Mode | Design workflow | Output |
| --- | --- | --- |
| SCADA Independent | Lay out a process schematic, bind tags, and validate controls | Published private SCAMATIC runtime or a runtime export for hosting |
| IoT Dashboard | Build a responsive dashboard from ThingsBoard, hosted MQTT, or simulated values | Published private dashboard or a runtime export for hosting |
| WinCC Unified PC V21 | Lay out static HMI widgets and industrial graphics | TIA Portal template package with layout, scripts, SVGs, and a Windows generator |

Folder icon by [Icons8](https://icons8.com/icon/cyyX0g91B7Bk/folder). [Add Folder icon by Icons8](https://icons8.com/icon/t1Qcwj65TMlm/add-folder).

The Builder also provides a separate **Edit → Markup** workspace for annotations and industrial symbols, with its own tools, properties, and layers. Save the markup into the project draft before continuing in Builder.

### Generate a WinCC project

1. Design the screen and choose **File → Export WinCC package**.
2. Extract the ZIP. On a Windows engineering workstation, prepare a TIA Portal V21 `.zap21` template containing one WinCC Unified PC station.
3. Run `Generate-WinCCProject.ps1` with the template archive and a new output directory. The generator uses TIA Portal Openness to create the screen objects in a copy of the template.
4. Open `SCAMATIC_Overview` in TIA Portal. The package uses static component defaults. Configure live tags and connections in TIA Portal when the project needs them.

The package includes the source SVGs and a mapping in `manifest.json`. The generator places the Graphic Views and associates graphics already available under the expected names in the template. Import and assign the supplied SVGs in **Project graphics** when those entries are absent. Native generation and runtime behavior still require verification in a TIA Portal V21 environment. [WinCC generator guide](api/_lib/wincc/README.md)

## Runtime deployment

For a SCADA Independent or IoT Dashboard project, publish a version and open **File → Deploy hosted runtime**. Export the Linux container package and deploy it to a host that runs Docker containers. The package starts the Axum and Tokio backend, serves the frontend from the same origin, and uses a dedicated MongoDB database with target-only credentials. [Hosted runtime runbook](hosted-runtime-rs/DEPLOY.md)

| Published profile | Hosted package behavior |
| --- | --- |
| Simulation | Runs simulated controls and Operation Shifter recipes with an authorized operator account |
| Monitor Only | Reads ThingsBoard or generic MQTT. A project with MQTT receives browser updates over SSE |
| Real PLC | Uses the monitor-only policy and reads eligible ThingsBoard telemetry |

## SCADA Independent workflow

1. Sign in to a private workspace using a revocable database session.
2. Create a SCADA project with a logical canvas.
3. Upload a self-contained SVG (maximum 5 MB). The server rejects scripts,
   event handlers, external resources, `foreignObject`, JavaScript URLs, and
   XML entities.
4. Create a mock boolean tag.
5. Add Indicator Lamp, Valve, Motor, Pump, Fan, active-flow Pipe, Value Span,
   Control Button, Tuning Slider, Text Label, Chart, and Control Pop-up
   components through the shared registry. Process equipment stays SCADA-only.
6. Import Node-RED flow JSON into reviewed tags and suggested components, or
   create tags manually.
7. Bind typed mock tags and configure rules, formatting, thresholds, and
   command behavior.
8. Edit using drag/resize, grid snapping, zoom, layers, multi-select,
   lock/hide, copy/paste, duplicate, and undo/redo.
9. Preview the draft using mock values and permission-aware mock commands.
10. Autosave with optimistic revision checking and local crash recovery.
11. Publish an immutable, checksummed version with draft revision and idempotency protection.
12. Browse version history or restore an older snapshot as a new version.
13. Open the private runtime at `/runtime/{projectSlug}`.
14. Execute project-scoped commands through the server command gateway.
15. Review publish, rollback, security, and command events in the audit panel.
16. Optionally protect each project with a hashed six-digit security PIN.

Roles are `OWNER`, `ADMIN`, `EDITOR`, `OPERATOR`, and `VIEWER`. Runtime and
command access are resolved server-side from workspace and project membership.

Project PIN protection is enforced by the API across Builder and published
Runtime routes. Unlocks are scoped to the authenticated browser session, expire
after eight hours by default, and are revoked when the PIN changes or the auth
session ends. Configure the bounded unlock lifetime with
`SCADA_PROJECT_UNLOCK_SECONDS`. Users with project-management permission can
recover a forgotten PIN only after re-entering their account password; recovery
attempts are rate-limited and audited. The PIN is a secondary project gate and
does not replace workspace RBAC or project membership checks.

The original mixer HMI remains available at `/legacy`.

### Node-RED flow import and export

Builder → File → **Import Node-RED JSON** parses an exported Node-RED flow
locally in the browser. The importer recognizes S7 endpoint variables,
ThingsBoard telemetry paths, S7 outputs, statically declared RPC methods, and
common Node-RED Dashboard nodes. It previews inferred data types, access modes,
and suggested Builder components before applying one undoable draft change.

Function-node JavaScript is never executed. Broker configuration, passwords,
tokens, and other credentials are not copied into the project schema. Re-import
uses source metadata and existing bindings to reuse tags and components instead
of duplicating them. Numeric control limits and any unresolved RPC mappings must
still be reviewed by the user before publishing.

Builder → File → **Export Node-RED JSON** performs the reverse conversion and
downloads a deterministic Node-RED flow from the current draft. The generated
flow includes native MQTT telemetry/RPC nodes, S7 nodes when a tag contains a
verified `metadata.plcAddress`, common Node-RED Dashboard nodes, and a comment
containing a safe metadata subset for accurate re-import. Tags without a PLC
address use explicit template or TODO nodes instead of fabricated mappings.

Exported broker and S7 configuration uses environment placeholders. JWTs,
device tokens, account passwords, connector references, and arbitrary component
properties are never serialized. Configure the ThingsBoard device token and PLC
endpoint in Node-RED before deploying the flow.

## Local setup

Copy `.env.example` to `.env` and configure `MONGO_URI`. Production deployments,
including the packaged Windows runtime, require MongoDB Atlas or a
transaction-capable replica set. Readiness fails with
`MONGO_TRANSACTIONS_REQUIRED` when the configured deployment cannot atomically
commit project changes and their audit events. Local development has
an intentional fallback account when auth variables are omitted:

```text
email:    admin@scada.local
password: admin
```

Production does not enable a default password. The configured owner is
bootstrapped into MongoDB with a salted scrypt password hash on first login.
Treat `SCADA_ADMIN_PASSWORD` as a one-time bootstrap credential: after the
owner can sign in and has changed the password through the application, clear
this variable from machine configuration and restart the service. The database
hash remains authoritative; retaining the plaintext bootstrap value only
extends its exposure window.
Set these variables:

```text
SCADA_ADMIN_EMAIL
SCADA_ADMIN_PASSWORD
SCADA_WORKSPACE_ID
APP_ORIGIN
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_REDIRECT_URI
VITE_GOOGLE_AUTH_URL
MONGO_URI
SCADA_CONNECTOR_MASTER_KEY
```

`VITE_GOOGLE_AUTH_URL` is the browser-visible Google OAuth start endpoint used
by the login button. `GOOGLE_REDIRECT_URI` must exactly match an authorized
redirect URI on the Google Web application client. The server validates OAuth
state and nonce, uses PKCE for the authorization-code exchange, verifies the
Google identity, and then creates the same revocable HttpOnly session used by
password login. Include a URL-encoded `next` query value for the final local
page after authentication; the Builder home is `?next=%2F`.

Register these exact callback URIs on the Google Web application client:

```text
https://your-own-redirect-url/api/auth/callback/google
http://localhost:5173/api/auth/callback/google
```

Then run:

```bash
npm ci
npm run dev
```

Frontend: `http://localhost:5173`

Local API: `http://localhost:3001`

### Tauri Desktop Connected

The Builder and published Runtime can also run as one Tauri desktop
application. The bundled React/Vite frontend remains compatible with the web
deployment, while Tauri owns two narrow native transports:

- authenticated API requests travel through a Rust HTTP client with an
  in-memory cookie jar and CSRF forwarding;
- Standard and Isaac stream tickets travel through a Rust WebSocket client,
  then reach React over a Tauri channel.

The desktop bridge accepts only `/api/*` and the shadow health endpoint. Stream
connections must use the same host as the configured control plane and exactly
`/runtime-stream` or `/isaac-stream`. HTTPS control planes require WSS. The
server remains authoritative for authentication, roles, project assignment,
engine selection, ticket validation, and Standard fallback.

For local development, start the Express control plane separately, then launch
the desktop shell:

```powershell
$env:SCAMATIC_DESKTOP_SERVER_ORIGIN = 'http://127.0.0.1:3001'
npm run dev:server
```

```powershell
$env:SCAMATIC_DESKTOP_SERVER_ORIGIN = 'http://127.0.0.1:3001'
npm run desktop:dev
```

Build a release installer against a clean HTTPS origin:

```powershell
$env:SCAMATIC_DESKTOP_SERVER_ORIGIN = 'https://scada-dhany-wtp.vercel.app'
npm run desktop:build
```

Desktop sessions intentionally stay in memory and therefore require a fresh
sign-in after the app exits; tokens are not written to local storage. Password
sign-in is supported in the first connected release. Google OAuth remains in
the web edition until a verified desktop callback/deep-link flow is added.
Caddy is unnecessary for the internal Tauri IPC path. A self-hosted live
Runtime still needs its existing HTTPS/WSS edge because the desktop connects to
the authoritative server.

#### One-installer local desktop

The Windows local flavor bundles the Tauri desktop, a production-only Node
runtime, the Express server and connector worker, and the Isaac binary. Its
per-machine NSIS installer registers **SCAMATIC Local Runtime** as a delayed
automatic Windows Service. Express continues to supervise the connector worker
and Isaac child process, while the service owns their complete process tree.
Users therefore open only **SCAMATIC Builder Local**; no terminal or manual
server start is required after installation or reboot.

Build the local NSIS installer with:

```powershell
npm run desktop:build:local
```

The local build is compiled against `http://127.0.0.1:3001`. It does not need
Caddy because the desktop-to-server path stays on loopback. The installer does
not embed `.env`, MongoDB credentials, connector secrets, or the connector
master key. Machine configuration is read from:

```text
C:\ProgramData\SCAMATIC\runtime.env
```

On the first interactive installation, a commissioning page first asks whether
this is a **new deployment** or an **existing database**. A new deployment
generates a 32-byte connector master key with the Windows cryptographic RNG. An
existing database requires the original master key (64-character hex or
32-byte base64); creating a replacement key would make its encrypted Data
Source and Chart credentials unreadable. The page also asks for the MongoDB
Atlas or transaction-capable replica-set URI, initial administrator email, a
password of at least ten characters, and
connector/archive hostname allowlists. It writes
`C:\ProgramData\SCAMATIC\runtime.env`, and restricts the file to Local System,
machine administrators, and read-only access for the dedicated
`NT SERVICE\SCAMATICRuntime` virtual service account. The service does not run
as Local System. Existing configuration is never replaced, so the page is
skipped during upgrades and repairs.

The packaged service accepts both `http://127.0.0.1:3001` and
`http://localhost:3001` as local application origins. Plain HTTP remains
restricted to these loopback aliases; non-local production origins must use
HTTPS. Browser navigation through `localhost` is redirected to the canonical
`127.0.0.1` origin so authentication cookies, local draft recovery, and UI
preferences do not split into two browser stores.

The installer also places a non-secret reference file at
`C:\ProgramData\SCAMATIC\runtime.env.example`. A fresh silent or passive install
must pre-provision the protected `runtime.env`; otherwise installation fails
with a non-zero exit code rather than reporting success with an unusable service.
After starting the service, the interactive
installer waits up to 60 seconds for `GET /health/data-plane/ready`, then checks
`GET /health/data-plane/key-compatibility`. That second probe unwraps only the
encrypted data keys and returns counts/status; it never returns a MongoDB URI,
ThingsBoard token, password, or plaintext secret. A failed
readiness check reports the MongoDB/log recovery path but leaves the automatic
service installed so it can recover when the dependency becomes available.
An incompatible-key warning means the service itself is installed, but legacy
Data Source/Chart credentials must not be used until the original key is
restored or a controlled rotation is completed.
Service output is appended to
`C:\ProgramData\SCAMATIC\logs\runtime.log`. Upgrade and uninstall stop the
entire runtime process tree first; uninstall deliberately preserves machine
configuration and logs for recovery. Code-sign the application binaries and
NSIS installer with the production publisher certificate before distribution.

### Verify a Windows installation

Run the read-only post-install verifier from an elevated PowerShell session:

```powershell
npm run desktop:verify-install
```

The verifier checks the Windows Service state, virtual service account,
automatic delayed start and recovery policy, per-service SID, quoted executable
command, runtime bundle, protected `runtime.env` ACL, runtime/log access, port
ownership, loopback-only binding, data-plane readiness, master-key
compatibility, and signatures for the Desktop, service, uninstaller, Isaac,
packaged Node runtime, and an explicitly supplied NSIS installer. It does not
start, stop, register, reconfigure, or delete the service, and it never prints
values from `runtime.env`.

An unsigned development build produces warnings. Make signature validation a
release-blocking check for the installer, Desktop, service, uninstaller, Isaac,
and packaged Node runtime. Pin project-owned artifacts to the production
publisher certificate:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify-windows-install.ps1 `
  -RequireSignature `
  -InstallerPath '<PATH_TO_SIGNED_NSIS_INSTALLER>' `
  -ExpectedPublisherThumbprint '<PRODUCTION_CERTIFICATE_THUMBPRINT>'
```

The supported release orchestrator signs the service and Isaac before staging,
passes an ephemeral publisher configuration to Tauri for the Desktop and NSIS,
then runs the artifact gate automatically:

```powershell
npm run desktop:release:windows -- `
  -ExpectedPublisherThumbprint '<PRODUCTION_CERTIFICATE_THUMBPRINT>' `
  -TimestampUrl '<CERTIFICATE_AUTHORITY_TIMESTAMP_URL>'
```

This gate requires a valid, timestamped production-publisher signature on the
Desktop executable, runtime service, Isaac data-plane, and NSIS installer. It
also requires a valid vendor signature on the packaged Node runtime. The
post-install verifier above remains mandatory because it additionally verifies
the generated uninstaller and the live Windows Service installation.

Certificate storage rules, the protected GitHub Actions workflow, required
secrets, checksum handling, and clean-VM acceptance steps are documented in
[`docs/runbooks/windows-code-signing-release.md`](docs/runbooks/windows-code-signing-release.md).

Use `-Json` for machine-readable output. The process exits with code `1` when
any required check fails and `0` when required checks pass; warnings do not
change the exit code. After the initial run succeeds, reboot Windows and run the
same command again to validate real boot recovery.

### Connector master-key rotation

Do not replace `SCADA_CONNECTOR_MASTER_KEY` directly on a database that already
contains encrypted secrets. Use the bundled rotation utility as an
administrator. The complete operator procedure, recovery rules, troubleshooting,
and audit checklist are maintained in
[`docs/runbooks/windows-master-key-rotation.md`](docs/runbooks/windows-master-key-rotation.md).

The abbreviated flow is:

1. Back up the database and `C:\ProgramData\SCAMATIC\runtime.env`.
2. Generate a new key with `scamatic-runtime-service.exe generate-master-key`.
3. Set the new value as `SCADA_CONNECTOR_MASTER_KEY` and place the old value in
   `SCADA_CONNECTOR_PREVIOUS_MASTER_KEYS`.
4. Run a dry run while the service is available:
   `resources\runtime\node.exe resources\runtime\scripts\rotate-connector-master-key.js`.
5. Put every SCAMATIC deployment that writes to the same database in maintenance
   mode, stop `SCAMATICRuntime`, then repeat the command with `--apply`. The
   utility aborts before writing if any record cannot be unwrapped and rewraps
   only data keys inside one conflict-guarded MongoDB transaction.
6. Remove `SCADA_CONNECTOR_PREVIOUS_MASTER_KEYS`, start the service, and verify
   `/health/data-plane/ready` plus `/health/data-plane/key-compatibility`.

The `--apply` path refuses to run while the Windows Service is active. Keep the
old key until post-rotation verification reports zero incompatible records and
zero records requiring rotation.

### Self-hosted single-origin runtime

The recommended self-hosted path exposes the frontend, REST API, and runtime
WebSocket from Express on one port. In `embedded` mode Express also supervises
the existing Node connector worker over private process IPC, so neither the
worker nor the Rust shadow data-plane needs a browser-facing port.

```powershell
npm run build
$env:APP_ORIGIN = 'http://127.0.0.1:3001'
$env:SCAMATIC_BIND_HOST = '127.0.0.1'
$env:CONNECTOR_PLATFORM_ENABLED = 'true'
$env:CONNECTOR_EXECUTION_MODE = 'worker'
$env:CONNECTOR_STREAM_MODE = 'embedded'
$env:SERVE_STATIC_FRONTEND = 'true'
npm run start
```

The application is then available at `http://127.0.0.1:3001`, including
`/api/*` and `/runtime-stream`. Do not start `npm run dev:worker` in embedded
mode because Express already owns and supervises that child process. Existing
deployments can retain `CONNECTOR_STREAM_MODE=standalone`, port `3002`, and an
explicit `CONNECTOR_STREAM_PUBLIC_URL` while migrating.

The Node server binds to `127.0.0.1` by default. Network exposure requires an
explicit `SCAMATIC_BIND_HOST=0.0.0.0` or `::` and should be paired with a host
firewall, TLS reverse proxy, and a reviewed `APP_ORIGIN` allowlist.

The Node worker remains the sole connector telemetry source and RPC executor.
The private IPC boundary can additionally mirror sanitized events into the
Rust/Tokio/Axum worker without changing command ownership or acknowledgment
semantics. When the Isaac canary is enabled, Axum may fan those events out to
authorized project sessions, but still owns no connector or command state.

### Rust shadow data-plane (Phase 2)

Phase 2 compiles a real Rust worker that validates mirrored telemetry and
operator-safe command status, tracks counters, and exposes private Axum health
and Prometheus metrics on a dynamic `127.0.0.1` port. It never receives MongoDB
or connector credentials, never contacts ThingsBoard, and never performs an
actuation.

The Axum telemetry hot path deserializes batches into bounded typed events,
shares each immutable batch between WebSocket subscribers through `Arc`, and
serializes only the events allowed for each runtime scope. This avoids cloning
the complete JSON object graph per subscriber while preserving the existing
NDJSON ingress and `tag-batch` WebSocket contracts. Run the repeatable local
comparison with `npm run bench:isaac`; benchmark ratios are machine- and
workload-specific and must not be treated as universal throughput claims.

The private `/metrics` endpoint additionally reports telemetry ingress bytes,
decode time, subscriber count, encoded bytes, encode time, lagged clients, and
delivered events. These counters make production tuning evidence-based without
including tag values or secret material.

### Local RPC performance

Desktop commands continue to enter through `127.0.0.1:3001`, remain durable and
idempotent in MongoDB, and execute only in the managed Node connector worker.
Authentication joins the live session, user, and workspace membership in one
server-side MongoDB command instead of two network waves. For Operator requests,
the project assignment lookup overlaps the project, runtime-session, and
idempotency reads while preserving the same live authorization decision.
Independent project/session reads used by status polling run concurrently. The
worker also keeps a bounded, expiring LRU of immutable published versions so a
repeated command does not reload the same schema on every dispatch batch.
Worker authorization inserts the already-authorized command and its audit event
in one MongoDB transaction, avoiding a separate requested-state write while
preserving the fail-closed audit boundary.
Simulation completion likewise stores its two audit records and one final
command through two operations in one transaction instead of six sequential
writes. Explicit boolean toggle intents also skip the legacy state-history read,
which remains available for older clients that omit the target value. Runtime
metrics now begin at the operator intent, so confirmation and
bounded queue delay are visible separately from API and database time.
Runtime command rate limits reserve small, bounded permit leases, so normal
operator bursts do not require a control-database write for every press while
the shared per-user/project ceiling remains enforced. Each lease is replenished
asynchronously at a bounded low-water mark so a later press does not absorb the
periodic reservation delay. Control Buttons retain at
most one pending intent: toggle commands coalesce to the latest desired state,
pulses retain one trailing edge, and device commands remain strictly serialized.
Periodic worker reconciliation batch-loads environments, projects, versions,
and drafts. Published `Smart` and `Always On` projects skip the active-session
query because a session cannot change their lifecycle decision.

Worker readiness at `/health/data-plane/ready` includes safe aggregate RPC
diagnostics: queue pressure, version-cache hits/misses, terminal status counts,
and bounded `p50`/`p95`/`p99` phase timings. Payload values, request IDs, JWTs,
connector secrets, and tag identities are never included. Run the controlled
round-trip comparison with `npm run bench:rpc`; it measures overlapped reads,
cached reads, and the avoided authorization write using controlled MongoDB
delays—not Internet or ThingsBoard latency.

```powershell
npm run rust:test
npm run rust:build
$env:SCADA_RUST_SHADOW_ENABLED = 'true'
npm run start
```

Development automatically discovers the Cargo workspace `target/release` and
then `target/debug`. A packaged deployment can set `SCADA_RUST_SHADOW_BINARY` to an
absolute prebuilt binary path, so the eventual installer will not require a
Rust toolchain. Shadow readiness is available through Express at
`GET /health/data-plane/shadow`; the response also reports the private Axum
health URL and observation counters. Set `SCADA_RUST_SHADOW_ENABLED=false` to
roll back instantly to the Phase 1 Node-only behavior.

### Runtime worker modes

Workspace administrators configure each project from
**Settings → Runtime worker mode**. The Windows Service and its supervisor stay
available in every mode; the setting controls only the project's configured
datasource connections:

- `smart` is the default. Published projects remain connected, active runtime
  sessions remain connected, and an unpublished draft stays warm for 30 minutes
  after its latest save;
- `always-on` keeps every enabled and valid datasource connection for the
  project alive in the background;
- `on-demand` connects only while an unexpired operational runtime session
  exists. Session creation wakes the worker immediately, while the periodic
  reconciliation remains the durable fallback.

Missing or invalid legacy values resolve to `smart`. Every change requires
`workspace.manage`, is recorded as `project.runtime-worker-mode.updated`, and
is committed in the same MongoDB transaction as its audit event. Production
therefore requires MongoDB Atlas or a transaction-capable replica set; startup
and readiness report `MONGO_TRANSACTIONS_REQUIRED` before an administrator can
encounter a generic save failure. The change does not alter immutable published
versions. Isaac enablement is independent
and remains disabled by the packaged service configuration.

### Runtime engine preference

Projects can independently choose an operational runtime engine preference:
`standard` or `isaac`. This is deliberately separate from the published
`simulation`, `real`, and `monitor` safety profiles. Engine preference is
project metadata, so changing it does not alter an immutable published screen
or its checksum.

Isaac now has an opt-in Axum WebSocket canary. It is selected only when all of
these checks pass:

- `SCADA_RUST_SHADOW_ENABLED=true` and `SCADA_ISAAC_CANARY_ENABLED=true`;
- the project already carries explicitly provisioned canary eligibility;
- the Rust worker reports that its gateway is ready;
- `SCADA_ISAAC_STREAM_PUBLIC_URL` is a valid WebSocket URL (`wss:` is required
  in production).

For a local canary behind Vite, use `/isaac-stream` on the frontend origin and
set `SCADA_ISAAC_STREAM_PUBLIC_URL=ws://localhost:5173/isaac-stream`. For the
included Caddy edge on port `8088`, use
`ws://localhost:8088/isaac-stream` locally or the corresponding public `wss:`
URL in production. Axum itself remains bound to `127.0.0.1:3003`.

Each Isaac ticket is single-use and engine-bound. Axum delegates ticket
consumption and session authorization to a private loopback Node endpoint,
then revalidates the revocable auth and runtime scope every five seconds by
default. If eligibility or Axum connectivity fails, Runtime requests a fresh
Standard session. This fallback changes only the stream transport: telemetry
ingestion and every RPC continue to use the existing Node path.

To stop the canary immediately, set `SCADA_ISAAC_CANARY_ENABLED=false` and
restart Express. Project preferences can remain set to Isaac; the server will
select Standard and return `ISAAC_UNAVAILABLE` until the canary is available.
The canceled Builder rollout control is no longer exposed. Existing project
eligibility metadata remains fail-safe behind the global flag and bounded
session revalidation.

### Optional Caddy edge

Caddy is not required for the Standard runtime. It remains useful for public
TLS and for the Isaac canary: the included `Caddyfile` forwards only
`/isaac-stream` to loopback Axum and sends every other route, including the
Standard WebSocket, to Express:

```powershell
caddy validate --config .\Caddyfile
caddy run --config .\Caddyfile
```

### MongoDB connection troubleshooting

`DATABASE_UNAVAILABLE` means the API could not establish a MongoDB connection;
it is not an invalid-login response. For an Atlas `mongodb+srv://` URI, a
`querySrv ECONNREFUSED` error indicates that the current DNS resolver, VPN, or
firewall is blocking the SRV lookup. Verify Atlas Network Access, try a DNS
resolver that supports SRV records, and confirm that corporate/VPN policy allows
MongoDB Atlas DNS and outbound database traffic. The API disables implicit
Mongoose buffering, so connectivity failures return HTTP 503 instead of an
unrelated query timeout.

Use `GET /api/health` as the API liveness probe and
`GET /api/health?check=readiness` as the database-backed readiness probe. The
embedded connector worker exposes `GET /health/data-plane/live` and
`GET /health/data-plane/ready` through Express. Standalone mode retains
`GET /health/live` and `GET /health/ready` on `CONNECTOR_STREAM_PORT`. The
optional Rust observer reports separately through
`GET /health/data-plane/shadow` and never gates active worker readiness. The
worker retries transient MongoDB startup failures
with bounded exponential backoff; tune it with
`CONNECTOR_MONGO_STARTUP_MAX_ATTEMPTS`, `CONNECTOR_MONGO_RETRY_INITIAL_MS`, and
`CONNECTOR_MONGO_RETRY_MAX_MS`. A max-attempt value of `0` keeps retrying while
the liveness probe remains available and readiness stays at HTTP 503.

The local/staging API also warms its MongoDB connection in the background after
the HTTP listener starts. Configure its bounded exponential retry with
`API_MONGO_STARTUP_MAX_ATTEMPTS`, `API_MONGO_RETRY_INITIAL_MS`, and
`API_MONGO_RETRY_MAX_MS`. The default max-attempt value is `0`, so a transient
cold-start outage does not require a second API restart; configuration errors
still fail fast and keep readiness at HTTP 503 until corrected. Set
`MONGO_READINESS_TIMEOUT_MS` to bound each readiness response while the
background connection attempt continues.

Published commands retain their terminal `ACKNOWLEDGED`, `REJECTED`, `TIMEOUT`,
or `FAILED` result in the runtime, including request and correlation IDs. If
the initial command request returns a non-terminal status, Runtime reconciles
it through the authenticated command-status endpoint before reporting success.

### Dedicated Chart telemetry database

Chart history uses a separate MongoDB time-series storage plane. An OWNER or
ADMIN can configure it from Builder → Chart storage. The connection URI is a
write-only field: the API envelope-encrypts it with
`SCADA_CONNECTOR_MASTER_KEY`, binds the ciphertext to the workspace, and never
returns the URI to Builder or Runtime. `CHART_MONGO_URI` remains an optional
server-managed fallback when no workspace configuration exists.

Use a telemetry-only MongoDB cluster; do not reuse `MONGO_URI` in production.
Set `CHART_MONGO_ALLOWED_HOSTS` to the approved telemetry hostname. The worker
writes numeric `good` samples in bounded batches, while the control database
continues to hold only the latest tag snapshot required by commands and runtime
status.

Every sample is partitioned by `workspaceId`, `projectId`, `sourceId`, and
`tagId`. MongoDB TTL retention is configured with
`CHART_MONGO_RETENTION_DAYS`. `CHART_MONGO_MAX_QUEUE` bounds worker memory if
the archive becomes unavailable; the live WebSocket stream remains active and
the runtime reports `ARCHIVE DEGRADED` instead of failing the board.

The API and worker need the same control-plane database and wrapping key so the
worker can reload workspace storage changes without a restart. Database
credentials remain server-side and are never written to a project schema or
returned to a runtime client. See
[ADR 0002](docs/adr/0002-chart-telemetry-storage.md).

## Verification

```bash
npm test
npm run build
npm run smoke:phase3 # requires the local API and configured MongoDB
```

The WinCC flow importer ships a WebAssembly asset built from `wincc-flow-rs`. To rebuild the asset after editing the converter, install the Rust `wasm32-unknown-unknown` target and run `npm run build:wincc-flow`. Run `cargo test -p scamatic-wincc-flow` for the native converter tests.

## Architecture

- `shared/project-schema.js` — shared schema factory and publish validation.
- `shared/component-registry.js` — component registry and schema-safe defaults.
- `shared/control-popup.js` — Control Pop-up ownership, ordering, and cleanup helpers.
- `shared/runtime-evaluator.js` — safe structured rules, value formatting, and mock commands.
- `src/BuilderPlatform.jsx` — project home and visual editor.
- `src/platform/RuntimeCanvas.jsx` — renderer shared by builder preview and runtime.
- `src/runtime/RuntimeApp.jsx` — lightweight private runtime entry, scoped session, and command lifecycle.
- `src/platform/useEditorHistory.js` — transaction-aware undo/redo state.
- `api/[route].js` — consolidated Vercel dispatcher for the API handlers.
- `api/_handlers/projects.js` — project creation and listing.
- `api/_handlers/draft.js` — draft load/save with revision conflict detection.
- `api/_handlers/svg.js` — server-side SVG validation and asset persistence.
- `api/_handlers/publish.js` — transactional/idempotent validation and immutable snapshots.
- `api/_handlers/versions.js` — version history and restore-as-new-version.
- `api/_handlers/runtime.js` — private active-version runtime endpoint.
- `api/_handlers/runtime-session.js` — short-lived project/version-scoped runtime sessions.
- `api/_handlers/commands.js` — server-side allowlisted command gateway with replay protection.
- `api/_handlers/audit.js` — project audit query endpoint.
- `api/_handlers/members.js` — workspace users, roles, and project assignments.
- `api/_handlers/runtime-export.js` — package exports from a published runtime snapshot or a saved WinCC draft.
- `api/_lib/wincc-export.js` — WinCC template manifest, script examples, and bundled graphics.
- `hosted-runtime/` — published runtime contract, browser entry point, and deployment export.
- `hosted-runtime-rs/` — Axum and Tokio backend for hosted runtimes, plus the Linux container and deployment guide.
- `api/_lib/auth.js` — opaque revocable HttpOnly sessions and CSRF protection.
- `api/_lib/authorization.js` — centralized capability and project-scope resolver.
- `api/_lib/chart-telemetry-store.js` — isolated MongoDB time-series history store.
- `server/connectors/telemetry-batch-writer.js` — bounded non-blocking telemetry batches.

## ThingsBoard connector vertical slice

The connector platform now separates the HTTP control plane, encrypted secret
store, persistent worker, and normalized runtime stream. Schema 1.0.0, 1.1.0,
and 1.2.0 drafts are upgraded to 1.3.0 when opened or published. Schema 1.2.0
added Control Pop-up as a reference-based wrapper: Control Buttons and Tuning
Sliders remain normal components but can belong to one Pop-up and are
suppressed from the root runtime canvas while assigned. Schema 1.3.0 adds
bounded adaptive tag freshness. Periodic tags may learn healthy publish jitter
without expanding the stale threshold beyond three times its configured floor.
Event-driven tags remain quiet while the connector is online, become
disconnected with the connector, and return to good only after a fresh sample.
The legacy browser connector remains under `/legacy` for protocol comparison,
but `/api/settings` no longer stores or returns plaintext credentials by
default. A temporary, read-only compatibility bridge can be enabled with
`LEGACY_DIRECT_THINGSBOARD_ENABLED=true` while an existing `/legacy` HMI is
migrated. This intentionally preserves its browser-visible ThingsBoard token,
so it must not be treated as the final Builder/runtime architecture.

Builder connectors can use **Connect ThingsBoard** in the Data sources panel to
exchange an account login for an encrypted access/refresh token pair. The
password is used only for that exchange and is never persisted. Active worker
and serverless connectors refresh the JWT five minutes before expiry, coordinate
concurrent refreshes through a short MongoDB lease, and retry one unauthorized
upstream request after rotation. Existing manual JWT connectors remain
supported and can be upgraded through the same button. A manual JWT rotation
clears any older refresh token; automatic mode accepts access and refresh tokens
only as one replacement pair.

See [the architecture decision](docs/adr/0001-connector-platform.md) and [the
staging runbook](docs/runbooks/thingsboard-staging.md). The platform and live
commands are separate, default-off feature flags.

For this first slice, sanitized SVG assets are stored in MongoDB. Moving asset
content to object storage and integrating a managed OIDC identity provider
remain foundation work before a public production release. Real telemetry and
command connectors are intentionally deferred to Phase 4; Phase 3 uses the
server-side mock adapter.
