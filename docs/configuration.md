# Configuring pi-otel

The settings and their variables are in the [README](../README.md#configure).

## The menu

- Up and Down select a setting. In pi's fullscreen mode, you can also use the mouse.
- Enter toggles content capture. On the endpoint or the cap, Enter opens a field.
- In a field, Enter saves the value. Enter on an empty field removes the value.
- Escape in a field goes back to the list. Escape in the list closes the menu.

## The file

- **Its keys:** `captureContent`, `endpoint` and `contentMaxBytes`.
- **Who writes it:** `/otel`. A change that you make by hand applies at the next `/otel` or the next start of pi.
- **When a change applies:** at once, in the pi process that runs `/otel`. A new endpoint applies when the open prompt ends.

## Variables for one signal

Each `OTEL_EXPORTER_OTLP_*` variable also has a form for one signal, such as `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`.
