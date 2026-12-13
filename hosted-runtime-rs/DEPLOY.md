# Host a published SCAMATIC runtime

The ZIP contains one published SCADA or IoT Dashboard. The container serves the
frontend and API from one origin using Axum and Tokio. The production process is
the Rust binary.

## Configure and start

1. Extract the ZIP on a Linux host with Docker and its Compose plugin, or use a
   container host that builds a Dockerfile and can keep the HTTP service running.
2. Copy `.env.example` to `.env` for Compose. On a container platform, use its
   secret or environment settings. Set `MONGO_URI` to a new, dedicated database
   with a database name in the URI. The Rust target uses its own collections.
3. Set `APP_ORIGIN` to the exact HTTPS origin that users open. Set
   `SCADA_ADMIN_EMAIL` and `SCADA_ADMIN_PASSWORD` to the target login. Use a
   fresh target PIN in `SCADA_RUNTIME_PIN` if the published project uses a PIN.
4. For **Monitor Only** with ThingsBoard, add the exact ThingsBoard hostname to
   `CONNECTOR_ALLOWED_HOSTS` and set `RUNTIME_THINGSBOARD_CREDENTIALS`.
   The object keys are the connector IDs, or `CONNECTOR_ID:ENVIRONMENT` if an
   ID has multiple environments. Each entry accepts `jwt` and an optional
   `refreshToken`. Supply a valid JWT when restarting. Refreshed tokens are
   held in memory and the configured environment remains the source on restart.
5. If the publication uses **Hosted MQTT**, follow the MQTT configuration below.
6. Run `docker compose up -d --build`. On a VPS, point your TLS reverse proxy
   to `127.0.0.1:3000`. On a container platform, route its HTTPS endpoint to
   the application's `PORT`. Check `/health/ready` for `backend: axum-tokio`.
7. Start with one runtime replica. Browser sessions and telemetry connections
   live in that process. Open the domain and sign in. A restart expires
   existing browser sessions.

For a VPS with limited build resources, run `docker compose build` on a machine
with the same CPU architecture and export the image with
`docker save -o scamatic-runtime.tar scamatic-hosted-runtime:local`. Load it on
the VPS with `docker load -i scamatic-runtime.tar` and start it with
`docker compose up -d --no-build` from the extracted package. Use
`SCAMATIC_RUNTIME_IMAGE` to select a different image tag when needed.

The image build verifies the deployment checksum. Startup verifies it again
and checks ownership of the target database and active snapshot. Keep the same
database for newer versions of the same project. To restore older layout or
bindings, publish the previous design as a new version before redeploying.
The first Axum deployment uses a separate database from the Builder and from
any legacy Node-hosted runtime.

## Hosted MQTT with Node-RED or a gateway

1. In Builder, open **Data sources → Configure hosted MQTT**. Add an exact
   MQTT topic such as `mixing-unit/telemetry`. Select an attached ThingsBoard
   source to replace it while preserving its tag IDs and key mappings.
2. In **Tags & simulation**, select **Monitor Only**. Bind each telemetry tag
   to the MQTT source and set its **Path / telemetry key** to a key sent by the
   publisher. Publish and export the Axum ZIP.
3. Set `RUNTIME_MQTT_URL=mqtts://broker.example.com:8883` on the hosting target.
   Set `RUNTIME_MQTT_USERNAME` and `RUNTIME_MQTT_PASSWORD` to a broker account with
   subscription access to the published topics. Use distinct publisher and
   subscriber accounts. One persistent broker connection serves up to eight
   sources and 1,024 readable tags in the published project.
4. For a private broker CA, mount its PEM file read-only into the container and
   set `RUNTIME_MQTT_CA_FILE` to the mounted path, for example
   `/run/secrets/mqtt-ca.pem`. With Compose, add a read-only bind mount for
   that path in an override file. The default trust store is used without a
   custom CA. Keep the URL and credentials in the target environment.
5. Configure the publisher to send a UTF-8 JSON payload with the measurement's
   Unix timestamp in milliseconds and a flat map of typed values. A message
   may contain a subset of the keys. Advance the timestamp for each updated
   tag and keep the publisher clock synchronized.

```json
{"ts":1796520000000,"values":{"tankLevel":47.2,"pumpRunning":true}}
```

For an existing Node-RED flow that emits a flat telemetry object, add a branch
with a Function node and an MQTT Out node using QoS 1. Configure MQTT Out with
the broker's TLS settings and the publisher account.

```js
msg.topic = 'mixing-unit/telemetry';
msg.payload = { ts: msg.sampleTimestamp ?? Date.now(), values: msg.payload };
return msg;
```

Use the gateway's measurement timestamp for `msg.sampleTimestamp` when
available. Retained values keep their original timestamp. They can load an
initial view and are marked stale when the periodic tag's freshness window
has expired. QoS 1 duplicates and older samples cannot overwrite newer data.
The runtime reconnects and resubscribes when the broker becomes available.

The runtime streams updates over SSE. Configure the HTTPS proxy to stream
`/api/runtime-events` without response buffering or caching and allow at least
60 seconds of idle time. A heartbeat is sent every 15 seconds. The browser
uses authenticated polling while the stream reconnects. Use the exported
Axum runtime to see live MQTT values from this source.

## Profiles in this release

- **Simulation** runs the internal simulated dashboard. Supported commands are
  toggle, configured value, pulse, and tuning sliders. MongoDB retains command
  acknowledgements and the simulated values they restore for seven days.
  Operation Shifter supports Manual, Auto, and Reset. Auto uses the published
  recipe and checks the selected steps, order, and delay on the server. Keep the
  initiating browser session open while an Auto sequence runs. Restarting the
  runtime restores acknowledged simulated values and ends the active sequence.
  Chart history is session-only.
- **Monitor Only** reads ThingsBoard through shared polling and MQTT through
  a shared broker subscription. MQTT projects send telemetry to browsers
  through SSE. All runtime commands are rejected. Published REAL PLC
  profiles also receive Monitor Only policy when hosted.

To test the binary directly over loopback, set `SCAMATIC_LOCAL_TEST=1` and
`APP_ORIGIN=http://127.0.0.1:3000`. Production hosts use HTTPS.
