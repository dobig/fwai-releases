# Product usage data and diagnostics

fwai sends no product usage data by default.

## Product usage events

To collect usage events from your own servers in your own PostHog project, set
`T3CODE_TELEMETRY_ENABLED=true`, `T3CODE_TELEMETRY_KEY`, and `T3CODE_TELEMETRY_HOST` in the server's
environment before starting it. Events include the provider, catalog model name (non-catalog
models report as custom), reasoning effort, permission mode, turn result, duration, release
channel, and main-agent token totals when available. They do not include prompts, responses, file
contents, authentication tokens, conversation IDs, raw provider events, or child-agent output.

The desktop app reads these variables from your shell profile (for example `~/.zshrc`) on macOS
and Linux, so export them there and restart the app. On Windows, set them as user environment
variables.

Even when configured, events stay off while `DO_NOT_TRACK=1` is set or when a
[managed policy](./managed-policy.md#other-capabilities) sets `"telemetry": false`.

## Mobile diagnostics

The mobile app has separate **Send crash reports** and **Send connection traces** switches in
**Settings → About fwai → Diagnostics**.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the fwai Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of usage data—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

To send traces, metrics, or logs to an OpenTelemetry receiver, open
**Settings → Maintenance → Diagnostics**, select an environment, and enter each signal's OTLP HTTP
endpoint under **OpenTelemetry export** (for example `http://localhost:4318/v1/traces`). Save, then
restart that environment's server. The receiver must be reachable from the server's machine.
**Test** sends an empty export from the server to check an endpoint before or after you save it.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` environment variables override the saved
settings. An overridden signal shows **Set by environment** and names the variable that set it.
Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor
`OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with
`T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` /
`OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
Set `T3CODE_OTLP_PROTOCOL=http/protobuf` for receivers that do not accept JSON. An endpoint set
with `OTEL_EXPORTER_OTLP_*` takes its protocol from `OTEL_EXPORTER_OTLP_PROTOCOL` instead.
