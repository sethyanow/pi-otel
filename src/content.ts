import type {
  AssistantMessage,
  ImageContent,
  JsonObject,
  JsonValue,
  Message,
  StopReason,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import { type ContextWithSystemEvent, convertToLlm } from "@earendil-works/pi-coding-agent";
import type { Attributes } from "@opentelemetry/api";

/** A message of pi's agent loop. It includes the roles that only the coding agent has. */
export type AgentMessage = ContextWithSystemEvent["messages"][number];

/** The attributes that hold content. They exist only when content capture is on. */
const CONTENT_KEYS = [
  "gen_ai.system_instructions",
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "pi.tool.definitions",
  "prompt",
  "content",
] as const;

type ContentKey = (typeof CONTENT_KEYS)[number];

/** Content values by attribute. A key with no value is left out. */
export type Content = Partial<Record<ContentKey, string | undefined>>;

/** The content of one record as attributes. */
export type ContentAttributes = Content & {
  /** True when a marker took the place of a content value. */
  "pi.content.omitted"?: true;
};

/** The attributes of a record as the collector can take them. */
interface SendableRecord {
  readonly attributes: Attributes;
  /** The UTF-8 size of the content values among the attributes. */
  readonly contentBytes: number;
}

interface FittedContent {
  readonly content: ContentAttributes;
  /** The UTF-8 size of the content values, with a marker counted as it is. */
  readonly bytes: number;
}

const MEBIBYTE = 1024 * 1024;

// VictoriaTraces ignores a span over 2 MiB. This budget leaves room for the other attributes of the span.
const SPAN_CONTENT_BUDGET_BYTES = 1.5 * MEBIBYTE;

// The collector refuses a request over 64 MiB, so a record with more content than this can never arrive.
const RECORD_CONTENT_BUDGET_BYTES = 60 * MEBIBYTE;

export const FINISH_REASONS: Record<StopReason, string> = {
  stop: "stop",
  toolUse: "tool_calls",
  length: "length",
  error: "error",
  aborted: "error",
  pending: "pending",
  deferred: "deferred",
};

type Part =
  | { readonly type: "text"; readonly content: string }
  | { readonly type: "reasoning"; readonly content: string; readonly redacted?: true }
  | { readonly type: "tool_call"; readonly id: string; readonly name: string; readonly arguments: JsonObject }
  | { readonly type: "blob"; readonly modality: "image"; readonly mime_type: string; readonly content: string }
  | { readonly type: "tool_call_response"; readonly id: string; readonly response: ToolResponse };

interface ToolResponse {
  readonly content: Part[];
  readonly details: JsonValue | undefined;
  readonly is_error: boolean;
}

/** A message in the OpenTelemetry GenAI parts format. */
interface GenAiMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  /** pi's own role, when pi sends the message to the model under another role. */
  readonly pi_role?: string;
  readonly name?: string;
  readonly parts: Part[];
  readonly finish_reason?: string;
}

type Block = TextContent | ThinkingContent | ImageContent | ToolCall;

function part(block: Block): Part {
  switch (block.type) {
    case "text":
      return { type: "text", content: block.text };
    case "thinking":
      return block.redacted
        ? { type: "reasoning", content: block.thinking, redacted: true }
        : { type: "reasoning", content: block.thinking };
    case "image":
      return { type: "blob", modality: "image", mime_type: block.mimeType, content: block.data };
    case "toolCall":
      return { type: "tool_call", id: block.id, name: block.name, arguments: block.arguments };
  }
}

function parts(content: string | Block[]): Part[] {
  return Array.isArray(content) ? content.map(part) : [{ type: "text", content }];
}

function genAiMessage(message: Message): GenAiMessage {
  switch (message.role) {
    case "system": {
      const sections = Object.values(message.sections ?? {}).flatMap((section): Part[] =>
        section === null ? [] : [{ type: "text", content: section }],
      );

      return { role: "system", parts: [...parts(message.content), ...sections] };
    }

    case "user":
      return { role: "user", parts: parts(message.content) };
    case "assistant":
      return { role: "assistant", parts: parts(message.content) };
    case "toolResult":
      return {
        role: "tool",
        name: message.toolName,
        parts: [
          {
            type: "tool_call_response",
            id: message.toolCallId,
            response: { content: parts(message.content), details: message.details, is_error: message.isError },
          },
        ],
      };
  }
}

/** The messages as the model gets them. pi's own roles become user messages that keep `pi_role`. */
function genAiMessages(messages: readonly AgentMessage[]): GenAiMessage[] {
  return messages.flatMap((message) =>
    convertToLlm([message]).map((sent): GenAiMessage => {
      const converted = genAiMessage(sent);

      return sent.role === message.role ? converted : { role: converted.role, pi_role: message.role, parts: converted.parts };
    }),
  );
}

function withoutSystemPrompt(messages: readonly AgentMessage[]): readonly AgentMessage[] {
  return messages[0]?.role === "system" ? messages.slice(1) : messages;
}

/** The context of a model call without its leading system message, as JSON. */
export function contextJson(messages: readonly AgentMessage[]): string {
  return JSON.stringify(genAiMessages(withoutSystemPrompt(messages)));
}

/** The messages that came after the last assistant message, as JSON. They are the new input of a model call. */
export function newMessagesJson(messages: readonly AgentMessage[]): string {
  const context = withoutSystemPrompt(messages);

  return JSON.stringify(genAiMessages(context.slice(context.findLastIndex((message) => message.role === "assistant") + 1)));
}

export function messagesJson(messages: readonly AgentMessage[]): string {
  return JSON.stringify(genAiMessages(messages));
}

export function outputMessagesJson(message: AssistantMessage): string {
  return JSON.stringify([{ ...genAiMessage(message), finish_reason: FINISH_REASONS[message.stopReason] } satisfies GenAiMessage]);
}

export function systemInstructionsJson(systemPrompt: string): string {
  return JSON.stringify([{ type: "text", content: systemPrompt } satisfies Part]);
}

/** JSON text of a value that pi gives with no type, such as tool arguments. A missing value gives `null`. */
export function jsonText(value: JsonValue | undefined): string {
  return value === undefined ? "null" : JSON.stringify(value);
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Cuts a content value to `maxBytes` of UTF-8, at a character boundary, and appends how many bytes it cut. */
function capped(value: string, maxBytes: number): string {
  if (byteLength(value) <= maxBytes) return value;

  const bytes = Buffer.from(value, "utf8");
  let end = maxBytes;

  // A byte of the form 10xxxxxx continues a character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;

  return `${bytes.toString("utf8", 0, end)}…[truncated ${bytes.length - end} bytes]`;
}

/** The content values that exist, each cut to the cap when there is one. */
export function cappedContent(content: Content, maxBytes: number | undefined): Content {
  const result: Content = {};

  for (const key of CONTENT_KEYS) {
    const value = content[key];

    if (value !== undefined) result[key] = maxBytes === undefined ? value : capped(value, maxBytes);
  }

  return result;
}

function sizes(content: Content): { key: ContentKey; bytes: number }[] {
  return CONTENT_KEYS.flatMap((key) => (content[key] === undefined ? [] : [{ key, bytes: byteLength(content[key]) }]));
}

/**
 * The content, made to fit a budget.
 * The largest value becomes a marker that gives the reason and the byte count of the value, until the rest fits.
 * Content that fits comes back as it is.
 */
function fitted(content: Content, budgetBytes: number, reason: string): FittedContent {
  const largestFirst = sizes(content).toSorted((left, right) => right.bytes - left.bytes);
  let bytes = largestFirst.reduce((sum, size) => sum + size.bytes, 0);

  if (bytes <= budgetBytes) return { content, bytes };

  const result: ContentAttributes = { ...content, "pi.content.omitted": true };

  for (const size of largestFirst) {
    if (bytes <= budgetBytes) break;

    const marker = JSON.stringify({ omitted: reason, bytes: size.bytes });

    result[size.key] = marker;
    bytes += byteLength(marker) - size.bytes;
  }

  return { content: result, bytes };
}

/** The content of a span, within the span budget. The log event of the same message has the content whole. */
export function spanContent(content: Content): ContentAttributes {
  return fitted(content, SPAN_CONTENT_BUDGET_BYTES, "span budget").content;
}

function contentOf(attributes: Attributes): Content {
  const content: Content = {};

  for (const key of CONTENT_KEYS) {
    const value = attributes[key];

    if (value === undefined) continue;

    // SAFETY: only the recorder sets the content keys, and it sets each one to a string.
    content[key] = value as string;
  }

  return content;
}

/**
 * The attributes of a record as the collector can take them.
 * A record with more content than one request can carry gets markers in place of its largest content values.
 * Any other record comes back as it is.
 */
export function sendable(attributes: Attributes): SendableRecord {
  const whole = contentOf(attributes);
  const { content, bytes } = fitted(whole, RECORD_CONTENT_BUDGET_BYTES, "transport limit");

  return { attributes: content === whole ? attributes : { ...attributes, ...content }, contentBytes: bytes };
}
