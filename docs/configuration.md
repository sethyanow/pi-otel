# Configuring pi-otel

To install pi-otel, see the [README](../README.md#install).

The `/otel` command changes three settings. Environment variables change those three and all the others. A variable that is set where pi starts wins over the file that `/otel` writes. `/otel` shows the name of that variable.

## Settings for `/otel`

### Content capture

- **Default:** off.
- **Command:** `/otel content on` or `/otel content off`. `/otel content` with no value toggles it.
- **Variable:** `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`. `true`, `1`, `yes` or `full` is on.

### Endpoint

The address of the collector.

- **Default:** `http://localhost:4318`. With the `grpc` protocol, it is `http://localhost:4317`.
- **Command:** `/otel endpoint <url>`. `/otel endpoint default` removes the address from the file.
- **Variable:** `OTEL_EXPORTER_OTLP_ENDPOINT`.

### Cap

The largest size of one content value, in UTF-8 bytes.

- **Default:** no limit.
- **Command:** `/otel cap <bytes>`. `/otel cap none` removes the cap from the file.
- **Variable:** `PI_OTEL_CONTENT_MAX_BYTES`.

## Settings with only a variable

### Turn the extension off

Set `OTEL_SDK_DISABLED` to `true`. The default is `false`.

### Protocol

Set `OTEL_EXPORTER_OTLP_PROTOCOL` to `http/protobuf`, `http/json` or `grpc`. The default is `http/protobuf`.

### Headers, timeout and compression

These are the standard OTLP exporter settings, with the OTLP defaults:

- `OTEL_EXPORTER_OTLP_HEADERS`
- `OTEL_EXPORTER_OTLP_TIMEOUT`
- `OTEL_EXPORTER_OTLP_COMPRESSION`

### Turn one signal on or off

Set the variable of the signal to `otlp` or `none`. The default is `otlp`.

- `OTEL_TRACES_EXPORTER`
- `OTEL_LOGS_EXPORTER`
- `OTEL_METRICS_EXPORTER`

### Exporter settings for one signal

Each `OTEL_EXPORTER_OTLP_*` variable also has a form for one signal, such as `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. For that signal, it wins over the general variable.

### Service name and resource attributes

- `OTEL_SERVICE_NAME` sets the service name. The default is `pi`.
- `OTEL_RESOURCE_ATTRIBUTES` adds more resource attributes, as `key=value` pairs with commas between them.

### Metric export interval

`OTEL_METRIC_EXPORT_INTERVAL` is the time between metric exports, in milliseconds. The default is `60000`.

## The menu

- Up and Down select a setting. In pi's fullscreen mode, you can also use the mouse.
- Enter toggles content capture. On the endpoint or the cap, Enter opens a field.
- In a field, Enter saves the value. Enter on an empty field removes the value.
- Escape in a field goes back to the list. Escape in the list closes the menu.

## The file

- **Its path:** `configs/otel.json` in pi's agent folder. That folder is `~/.pi/agent` unless `PI_CODING_AGENT_DIR` moves it.
- **Its keys:** `captureContent`, `endpoint` and `contentMaxBytes`.
- **Who writes it:** `/otel`. A change that you make by hand applies at the next `/otel` or the next start of pi.
- **When a change applies:** at once, in the pi process that runs `/otel`. A new endpoint applies when the open prompt ends.
