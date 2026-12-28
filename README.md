# pi-otel

A [pi](https://pi.dev) extension that sends each pi session to an OpenTelemetry collector as traces, log events and metrics. It does not change pi's settings.

Each prompt is one trace, with a span for each model call and each tool call.

![A route map: pi connects to pi-otel, which sends traces, logs and metrics over OTLP to an OpenTelemetry receiver.](docs/trace.svg)

## Install

Try it for one run with `pi -e "git:github.com/sethyanow/pi-otel"`.

To load it every time, run `pi install git:github.com/sethyanow/pi-otel`.

Either way, pi clones the repo and installs its dependencies.

To remove it, run `pi remove git:github.com/sethyanow/pi-otel`.

## Configure

In pi's terminal interface, `/otel` opens a menu of the settings. Elsewhere, it shows them as text.

By default, pi-otel sends to a collector at `http://localhost:4318`. To use another address, run `/otel endpoint <url>`.

Content capture is off by default. To turn it on, run `/otel content on`. Content is the text and the images of the session. [Content](docs/telemetry.md#content) lists what it includes.

[Configuration](docs/configuration.md) lists every setting with its variable and default. It also covers which value wins, the menu keys, the settings file, and when a change applies.

## More

- [What it records](docs/telemetry.md): the spans, log events, metrics and content.
- [License](LICENSE): MIT.
