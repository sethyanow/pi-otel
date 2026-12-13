# What pi-otel records

## Signals

- **Traces.** One trace for each prompt. The span `invoke_agent pi` has one `chat <model>` span for each model call and one `execute_tool <tool>` span for each tool call. A retry is one more `chat` span. A tool that another tool runs is a span under that tool.
- **Log events.** Each event is in the context of its span, with the body `pi.<name>`. The names are `user_prompt`, `system_prompt`, `prompt_context`, `api_request`, `api_error`, `assistant_response`, `tool_result`, `context_message`, `compaction` and `usage_record`. `event.sequence` gives the order in the session.
- **Metrics.** The histogram `gen_ai.client.token.usage` and the counter `pi.cost.usage`, in USD. The token types overlap: `input` includes the cache tokens, and `total` is `input` plus `output`.

## Attributes

Every span and log event has `session.id` and `gen_ai.conversation.id`. Each one that belongs to a prompt has `prompt.id` too. The resource has `service.name`, which is `pi` by default, and pi's version.

`input_tokens` in a log event leaves out the cache tokens. `gen_ai.usage.input_tokens` on a span includes them.

## Content

Content is the text of the prompts, the answers, the system prompt, the tool definitions, the tool arguments and the tool results. It also includes the images, the messages of the context and the compaction summaries. The extension records content only when content capture is on. Messages are in the OpenTelemetry GenAI parts format.

- The cap applies to spans and log events. A value that the cap cuts ends with `…[truncated N bytes]`.
- A span has at most 1.5 MiB of content. Above that, `{"omitted":"span budget","bytes":N}` takes the place of the largest values, and the span has `pi.content.omitted=true`. The log event of the same message is not held to this limit.
- A span or log event with more than 60 MiB of content does not fit in a collector request of 64 MiB. `{"omitted":"transport limit","bytes":N}` takes the place of its largest values.
