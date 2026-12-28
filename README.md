# pi-otel

A [pi](https://pi.dev) extension that sends each pi session to an OpenTelemetry collector as traces, log events and metrics. It does not change pi's settings.

Each prompt is one trace, with a span for each model call and each tool call.

![Example trace for one prompt. The invoke_agent pi span contains two calls to stub-model with a bash tool call between them.](docs/trace.svg)

## Install

Try it for one run with `pi -e "git:github.com/sethyanow/pi-otel"`.

To load it every time, run `pi install git:github.com/sethyanow/pi-otel`.

Either way, pi clones the repo and installs its dependencies.

To remove it, run `pi remove git:github.com/sethyanow/pi-otel`.

## Configure

In pi's terminal interface, `/otel` opens a menu of the settings. Elsewhere, it shows them as text. With an argument from the table, `/otel` changes one setting directly.

`/otel` keeps its settings in `configs/otel.json` in pi's agent folder. That folder is `~/.pi/agent` unless `PI_CODING_AGENT_DIR` moves it.

| Setting                                                             | `/otel` argument          | Variable                                                                                     | Default                 |
| ------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------- | ----------------------- |
| content capture                                                     | `content [on\|off]`       | `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`: `true`, `1`, `yes` or `full` is on     | off                     |
| the address of the collector                                        | `endpoint <url>\|default` | `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                | `http://localhost:4318` |
| the largest size of one content value, in UTF-8 bytes               | `cap <bytes>\|none`       | `PI_OTEL_CONTENT_MAX_BYTES`                                                                  | no limit                |
| the extension is off                                                |                           | `OTEL_SDK_DISABLED`: `true`                                                                  | `false`                 |
| the protocol                                                        |                           | `OTEL_EXPORTER_OTLP_PROTOCOL`: `http/protobuf`, `http/json` or `grpc`                        | `http/protobuf`         |
| the standard OTLP exporter settings                                 |                           | `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_EXPORTER_OTLP_COMPRESSION` | the OTLP defaults       |
| one signal on or off                                                |                           | `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_METRICS_EXPORTER`: `otlp` or `none`      | `otlp`                  |
| the service name, and more resource attributes as `key=value` pairs |                           | `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`                                              | `service.name=pi`       |
| the time between metric exports, in milliseconds                    |                           | `OTEL_METRIC_EXPORT_INTERVAL`                                                                | `60000`                 |

`/otel content` with no value toggles content capture.

## Key things to know

- Content capture is off until you turn it on. Content is the text and the images of the session. [Content](docs/telemetry.md#content) lists what it includes.
- A variable that is set where pi starts wins over the file. `/otel` names it.
- With `grpc`, the default address is `http://localhost:4317`.

## More

- [What it records](docs/telemetry.md): the spans, log events, metrics and content.
- [Configuration](docs/configuration.md): the menu keys, the file, and when a change applies.
- [License](LICENSE): MIT.
