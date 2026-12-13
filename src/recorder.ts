import { createHash, randomUUID } from "node:crypto";

import {
  type AssistantMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  type ToolResultMessage,
  type Usage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type {
  AfterProviderResponseEvent,
  AgentSettledEvent,
  BeforeAgentStartEvent,
  ContextWithSystemEvent,
  ExtensionContext,
  MessageEndEvent,
  SessionCompactEvent,
  SessionCompactFailedEvent,
  SessionStartEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type Attributes,
  type Context,
  type Counter,
  type Histogram,
  ROOT_CONTEXT,
  SeverityNumber,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";

import type { Settings } from "./config.ts";
import {
  type AgentMessage,
  byteLength,
  cappedContent,
  type Content,
  contextJson,
  FINISH_REASONS,
  jsonText,
  messagesJson,
  newMessagesJson,
  outputMessagesJson,
  spanContent,
  systemInstructionsJson,
} from "./content.ts";
import type { Telemetry } from "./telemetry.ts";

/** The part of pi's handler context that the recorder reads. */
export interface PiContext {
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getEntries">;
  readonly model: { readonly provider: string; readonly id: string } | undefined;
}

type PromptTrigger = BeforeAgentStartEvent["messageType"] | "continuation";

/** One user prompt, from `before_agent_start` to `agent_settled`. It is one trace. */
interface Prompt {
  readonly span: Span;
  readonly context: Context;
  readonly id: string;
  runs: number;
  /** True when the span has the context of the first model call of the prompt. */
  hasContext: boolean;
  lastChatError: string | undefined;
  readonly totals: PromptTotals;
}

interface PromptTotals {
  chats: number;
  tools: number;
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

/** One model call, from `context_with_system` to the assistant `message_end`. */
interface Chat {
  readonly span: Span;
  readonly startedAt: number;
  /** The input whole, or nothing when content capture was off at the start of the call. */
  readonly input: Content;
  /** The content cap at the start of the call. */
  readonly inputMaxBytes: number | undefined;
  firstChunkAt: number | undefined;
  statusCode: number | undefined;
}

/** One tool call, from `tool_execution_start` to the `message_end` of its result. */
interface ToolCall {
  readonly span: Span;
  readonly context: Context;
  readonly argumentsJson: string;
  /** Set when the tool has ended. */
  resultJson: string | undefined;
}

/** Where the usage of one model call came from. */
interface UsageSource {
  /** `chat`, `compaction`, or the kind of a usage session entry. It is `pi.usage.source` in the cost metric. */
  readonly name: string;
  readonly provider: string | undefined;
  readonly model: string | undefined;
}

/** How a span ends when its own end event did not come. */
interface EarlyEnd {
  readonly attributes: Attributes;
  /** The error that ended the span. A session that shuts down is not an error of the span. */
  readonly error: string | undefined;
}

const RUN_ENDED: EarlyEnd = { attributes: { "error.type": "run_ended" }, error: "run_ended" };
const DUPLICATE_TOOL_CALL: EarlyEnd = { attributes: { "error.type": "duplicate_tool_call_id" }, error: "duplicate_tool_call_id" };
const SESSION_SHUTDOWN: EarlyEnd = { attributes: { "pi.ended_by": "session_shutdown" }, error: undefined };

const SHUTDOWN_BOUND_MS = 3000;

// The boundaries that the OpenTelemetry GenAI conventions give for token counts.
const TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];

/** The usage fields of a log event, with Claude Code's names and meanings: the input tokens leave out the cache. */
function usageFields(usage: Usage): Attributes {
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    cache_read_tokens: usage.cacheRead,
    cache_creation_tokens: usage.cacheWrite,
    cost_usd: usage.cost.total,
  };
}

/** Input tokens as the spans and the metrics count them: with the cache tokens. */
function inputTokensWithCache(usage: Usage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function toolContent(argumentsJson: string | undefined, resultJson: string | undefined): Content {
  return { "gen_ai.tool.call.arguments": argumentsJson, "gen_ai.tool.call.result": resultJson };
}

/** The lower of two content caps. Undefined means no cap. */
function lowerCap(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined || right === undefined) return left ?? right;

  return Math.min(left, right);
}

/** Marks a span that ends without its own end event. */
function markEarlyEnd(span: Span, end: EarlyEnd): void {
  span.setAttributes(end.attributes);

  if (end.error !== undefined) span.setStatus({ code: SpanStatusCode.ERROR, message: end.error });
}

/** The metrics SDK keeps the key of an undefined value, so such a key is left out here. */
function definedOnly(attributes: Readonly<Record<string, string | undefined>>): Attributes {
  return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined));
}

function promptText(message: UserMessage): string {
  return Array.isArray(message.content)
    ? message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
    : message.content;
}

function imageCount(message: UserMessage): number {
  return Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0;
}

/** The metric instruments of one telemetry. */
interface Instruments {
  readonly tokenUsage: Histogram;
  readonly cost: Counter;
}

function instrumentsOf(telemetry: Telemetry): Instruments {
  return {
    tokenUsage: telemetry.meter.createHistogram("gen_ai.client.token.usage", {
      description: "Tokens that model calls used, by token type.",
      unit: "{token}",
      advice: { explicitBucketBoundaries: TOKEN_BUCKETS },
    }),
    cost: telemetry.meter.createCounter("pi.cost.usage", { description: "Cost of model usage, by its source.", unit: "USD" }),
  };
}

/** Maps the pi events of one session to spans, log events and metrics. It holds the state of that session. */
export class SessionRecorder {
  #telemetry: Telemetry;
  /** Telemetry for other exporters, which waits for the open prompt to end. */
  #nextTelemetry: Telemetry | undefined;
  /** The stops of the telemetry that other telemetry replaced. */
  readonly #replacedTelemetryStops: Promise<void>[] = [];
  #settings: Settings;
  readonly #now: () => number;
  readonly #sessionAttributes: Attributes;
  #instruments: Instruments;
  readonly #toolCalls = new Map<string, ToolCall>();
  #prompt: Prompt | undefined;
  #chat: Chat | undefined;
  #turnIndex = 0;
  #eventSequence = 0;
  #systemPromptKey: string | undefined;
  /** True when the next model call starts from a context that no log event has yet. */
  #contextIsNew = true;
  #sessionEntriesSeen: number;

  constructor(telemetry: Telemetry, settings: Settings, now: () => number, event: SessionStartEvent, ctx: PiContext) {
    const sessionId = ctx.sessionManager.getSessionId();

    this.#telemetry = telemetry;
    this.#instruments = instrumentsOf(telemetry);
    this.#settings = settings;
    this.#now = now;
    this.#sessionAttributes = { "session.id": sessionId, "gen_ai.conversation.id": sessionId, "pi.session.reason": event.reason };
    // A resumed session already has entries. Only later ones are new.
    this.#sessionEntriesSeen = ctx.sessionManager.getEntries().length;
  }

  /**
   * Applies settings that the user changed in this session.
   * The settings apply from the next value that the recorder records.
   * `telemetry` is given when the exporters changed. It applies when no prompt is open, because the spans of a prompt end in the telemetry that started them.
   */
  changeSettings(settings: Settings, telemetry: Telemetry | undefined): void {
    this.#settings = settings;

    if (!telemetry) return;

    // Telemetry that a second change replaces before its turn came has recorded nothing.
    if (this.#nextTelemetry) this.#replacedTelemetryStops.push(this.#nextTelemetry.shutdown(SHUTDOWN_BOUND_MS));

    this.#nextTelemetry = telemetry;

    if (!this.#prompt) this.#useNextTelemetry();
  }

  beforeAgentStart(event: BeforeAgentStartEvent, ctx: PiContext): void {
    // A prompt that got no `agent_settled` is still open here.
    this.#endOpenSpans(RUN_ENDED);
    this.#endPrompt({ "pi.ended_by": "next_prompt" });
    this.#startPrompt(event.messageType, ctx);
  }

  agentStart(ctx: PiContext): void {
    const prompt = this.#prompt ?? this.#startPrompt("continuation", ctx);

    prompt.runs += 1;
  }

  turnStart(event: TurnStartEvent): void {
    this.#turnIndex = event.turnIndex;
  }

  contextWithSystem(event: ContextWithSystemEvent, ctx: PiContext): void {
    const prompt = this.#prompt;
    const startedAt = this.#now();

    const span = this.#telemetry.tracer.startSpan(
      `chat ${ctx.model?.id ?? "unknown"}`,
      {
        kind: SpanKind.CLIENT,
        startTime: startedAt,
        attributes: {
          ...this.#commonAttributes(),
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": ctx.model?.provider,
          "gen_ai.request.model": ctx.model?.id,
          "pi.agent.run.index": prompt?.runs,
          "pi.turn.index": this.#turnIndex,
          "pi.context.message_count": event.messages.length,
        },
      },
      prompt?.context ?? ROOT_CONTEXT,
    );

    this.#chat = {
      span,
      startedAt,
      input: this.#settings.captureContent ? { "gen_ai.input.messages": newMessagesJson(event.messages) } : {},
      inputMaxBytes: this.#settings.contentMaxBytes,
      firstChunkAt: undefined,
      statusCode: undefined,
    };
    this.#recordSystemPrompt(event.messages);
    this.#recordPromptContext(event.messages);
  }

  afterProviderResponse(event: AfterProviderResponseEvent): void {
    if (this.#chat) this.#chat.statusCode = event.status;
  }

  messageUpdate(): void {
    if (this.#chat) this.#chat.firstChunkAt ??= this.#now();
  }

  messageEnd(event: MessageEndEvent): void {
    const { message } = event;

    switch (message.role) {
      case "assistant":
        this.#endChat(message);
        break;
      case "user":
        this.#recordUserPrompt(message);
        break;
      case "toolResult":
        this.#recordToolResult(message);
        break;
      case "system":
        // The system prompt is recorded from the context of each model call.
        break;
      case "custom":
        this.#recordContextMessage(message, { custom_type: message.customType });
        break;
      case "bashExecution":
      case "branchSummary":
      case "compactionSummary":
        this.#recordContextMessage(message, {});
        break;
    }
  }

  toolExecutionStart(event: ToolExecutionStartEvent): void {
    this.#endToolEarly(event.toolCallId, DUPLICATE_TOOL_CALL);

    const parent = event.parentToolCallId === undefined ? undefined : this.#toolCalls.get(event.parentToolCallId);

    const span = this.#telemetry.tracer.startSpan(
      `execute_tool ${event.toolName}`,
      {
        kind: SpanKind.INTERNAL,
        startTime: this.#now(),
        attributes: {
          ...this.#commonAttributes(),
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": event.toolName,
          "gen_ai.tool.call.id": event.toolCallId,
          "gen_ai.tool.type": "function",
        },
      },
      parent?.context ?? this.#prompt?.context ?? ROOT_CONTEXT,
    );

    this.#toolCalls.set(event.toolCallId, {
      span,
      context: trace.setSpan(ROOT_CONTEXT, span),
      argumentsJson: jsonText(event.args),
      resultJson: undefined,
    });
  }

  toolExecutionEnd(event: ToolExecutionEndEvent): void {
    const toolCall = this.#toolCalls.get(event.toolCallId);

    if (!toolCall || toolCall.resultJson !== undefined) return;

    toolCall.span.setAttribute("pi.tool.duration_ms", event.durationMs);

    if (event.isError) {
      toolCall.span.setAttribute("error.type", "tool_error");
      toolCall.span.setStatus({ code: SpanStatusCode.ERROR });
    }

    toolCall.resultJson = jsonText(event.result);
    this.#endTool(toolCall, event.isError);
  }

  agentEnd(): void {
    this.#endOpenSpans(RUN_ENDED);
  }

  sessionCompact(event: SessionCompactEvent, ctx: PiContext): void {
    const { compactionEntry: entry } = event;

    this.#emit(
      "compaction",
      this.#prompt?.context,
      {
        trigger: event.reason,
        pre_tokens: entry.tokensBefore,
        success: true,
        will_retry: event.willRetry,
        ...(entry.usage ? usageFields(entry.usage) : undefined),
      },
      this.#content(() => ({ content: entry.summary })),
    );

    // pi makes the summary with the model of the session.
    if (entry.usage) this.#recordUsage({ name: "compaction", provider: ctx.model?.provider, model: ctx.model?.id }, entry.usage);

    this.#contextIsNew = true;
  }

  sessionCompactFailed(event: SessionCompactFailedEvent): void {
    this.#emit("compaction", this.#prompt?.context, {
      trigger: event.reason,
      success: false,
      will_retry: event.willRetry,
      aborted: event.aborted,
      error: event.errorMessage,
    });
  }

  agentSettled(event: AgentSettledEvent, ctx: PiContext): void {
    this.#recordNewUsageEntries(ctx);

    const prompt = this.#prompt;

    if (!prompt) return;

    if (event.aborted) {
      prompt.span.setAttribute("error.type", "aborted");
    } else if (prompt.lastChatError !== undefined) {
      prompt.span.setAttribute("error.type", "error");
      prompt.span.setStatus({ code: SpanStatusCode.ERROR, message: prompt.lastChatError });
    }

    this.#endPrompt({ "pi.agent.aborted": event.aborted });
  }

  /** Ends every open span and flushes. The flush runs also when pi's context fails. */
  async shutdown(ctx: PiContext): Promise<void> {
    try {
      this.#recordNewUsageEntries(ctx);
    } finally {
      this.#endOpenSpans(SESSION_SHUTDOWN);
      this.#endPrompt({ "pi.ended_by": "session_shutdown" });
      await Promise.all([...this.#replacedTelemetryStops, this.#telemetry.shutdown(SHUTDOWN_BOUND_MS)]);
    }
  }

  #commonAttributes(): Attributes {
    return { ...this.#sessionAttributes, "prompt.id": this.#prompt?.id };
  }

  /** The content values, or nothing when content capture is off. `produce` runs only when it is on. */
  #content(produce: () => Content): Content {
    return this.#settings.captureContent ? cappedContent(produce(), this.#settings.contentMaxBytes) : {};
  }

  /**
   * The input of a model call as the settings allow it when the call ends.
   * The user can change the settings in the middle of a call. The lower of the two caps applies, so a cap that the user raised restores nothing.
   */
  #chatInput(chat: Chat): Content {
    const { captureContent, contentMaxBytes } = this.#settings;

    return captureContent ? cappedContent(chat.input, lowerCap(chat.inputMaxBytes, contentMaxBytes)) : {};
  }

  /** Emits one log event in the context of the span it belongs to. The event carries its content whole. */
  #emit(name: string, context: Context | undefined, attributes: Attributes, content: Content = {}): void {
    this.#eventSequence += 1;
    this.#telemetry.logger.emit({
      eventName: name,
      body: `pi.${name}`,
      timestamp: this.#now(),
      severityNumber: name === "api_error" ? SeverityNumber.ERROR : SeverityNumber.INFO,
      context: context ?? ROOT_CONTEXT,
      attributes: {
        ...this.#commonAttributes(),
        "event.name": name,
        "event.sequence": this.#eventSequence,
        ...attributes,
        ...content,
      },
    });
  }

  #recordUsage(source: UsageSource, usage: Usage): void {
    const model = definedOnly({ "gen_ai.provider.name": source.provider, "gen_ai.request.model": source.model });

    const tokens = {
      input: inputTokensWithCache(usage),
      output: usage.output,
      total: usage.totalTokens,
      cache_read_input: usage.cacheRead,
      cache_write_input: usage.cacheWrite,
      reasoning_output: usage.reasoning ?? 0,
    };

    for (const [type, count] of Object.entries(tokens)) {
      // Each source is a model call, so its tokens are chat tokens.
      if (count > 0) this.#instruments.tokenUsage.record(count, { "gen_ai.operation.name": "chat", ...model, "gen_ai.token.type": type });
    }

    if (usage.cost.total > 0) this.#instruments.cost.add(usage.cost.total, { ...model, "pi.usage.source": source.name });
  }

  /** Emits `usage_record` for each usage session entry that came since the last check, such as cache warming. */
  #recordNewUsageEntries(ctx: PiContext): void {
    const entries = ctx.sessionManager.getEntries();

    for (const entry of entries.slice(this.#sessionEntriesSeen)) {
      if (entry.type !== "usage") continue;

      this.#emit("usage_record", this.#prompt?.context, { kind: entry.kind, model: entry.model, ...usageFields(entry.usage) });
      this.#recordUsage({ name: entry.kind, provider: entry.provider, model: entry.model }, entry.usage);
    }

    this.#sessionEntriesSeen = entries.length;
  }

  /** Emits `system_prompt` when the system prompt or the tools changed in this session. */
  #recordSystemPrompt(messages: readonly AgentMessage[]): void {
    const systemPrompt = getCurrentSystemPrompt(messages);

    const tools = getCurrentTools(messages).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));

    const toolsJson = JSON.stringify(tools);
    const sha256 = createHash("sha256").update(systemPrompt).digest("hex");
    const key = `${sha256} ${createHash("sha256").update(toolsJson).digest("hex")}`;

    if (key === this.#systemPromptKey) return;

    this.#systemPromptKey = key;
    this.#emit(
      "system_prompt",
      this.#prompt?.context,
      {
        system_prompt_length: systemPrompt.length,
        "system_prompt.sha256": sha256,
        tool_count: tools.length,
      },
      this.#content(() => ({ "gen_ai.system_instructions": systemInstructionsJson(systemPrompt), "pi.tool.definitions": toolsJson })),
    );
  }

  /** On the first model call of a prompt or after a compaction, records the whole context. */
  #recordPromptContext(messages: readonly AgentMessage[]): void {
    if (!this.#contextIsNew) return;

    this.#contextIsNew = false;

    const prompt = this.#prompt;
    const context = this.#content(() => ({ "gen_ai.input.messages": contextJson(messages) }));

    this.#emit("prompt_context", prompt?.context, { message_count: messages.length }, context);

    // The span keeps the context of the first model call. The context after a compaction is in the log event only.
    if (!prompt || prompt.hasContext) return;

    const systemInstructions = this.#content(() => ({
      "gen_ai.system_instructions": systemInstructionsJson(getCurrentSystemPrompt(messages)),
    }));

    prompt.hasContext = true;
    prompt.span.setAttributes(spanContent({ ...systemInstructions, ...context }));
  }

  #recordUserPrompt(message: UserMessage): void {
    const text = promptText(message);
    const images = imageCount(message);

    this.#emit(
      "user_prompt",
      this.#prompt?.context,
      {
        prompt_length: text.length,
        image_count: images,
      },
      this.#content(() => (images > 0 ? { prompt: text, "gen_ai.input.messages": messagesJson([message]) } : { prompt: text })),
    );
  }

  #recordContextMessage(message: AgentMessage, attributes: Attributes): void {
    this.#emit(
      "context_message",
      this.#prompt?.context,
      {
        pi_role: message.role,
        ...attributes,
      },
      this.#content(() => ({ "gen_ai.input.messages": messagesJson([message]) })),
    );
  }

  #recordToolResult(message: ToolResultMessage): void {
    const toolCall = this.#toolCalls.get(message.toolCallId);
    const resultJson = toolCall?.resultJson ?? JSON.stringify({ content: message.content, details: message.details });

    this.#emit(
      "tool_result",
      toolCall?.context ?? this.#prompt?.context,
      {
        tool_name: message.toolName,
        tool_use_id: message.toolCallId,
        success: !message.isError,
        duration_ms: message.durationMs,
        tool_input_size_bytes: toolCall ? byteLength(toolCall.argumentsJson) : undefined,
        tool_result_size_bytes: byteLength(resultJson),
      },
      this.#content(() => toolContent(toolCall?.argumentsJson, resultJson)),
    );

    if (toolCall?.resultJson !== undefined) this.#toolCalls.delete(message.toolCallId);
  }

  #startPrompt(trigger: PromptTrigger, ctx: PiContext): Prompt {
    // Usage that came while pi was idle belongs to no prompt.
    this.#recordNewUsageEntries(ctx);

    const id = randomUUID();

    const span = this.#telemetry.tracer.startSpan(
      "invoke_agent pi",
      {
        kind: SpanKind.INTERNAL,
        startTime: this.#now(),
        attributes: {
          ...this.#sessionAttributes,
          "prompt.id": id,
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": "pi",
          "gen_ai.provider.name": ctx.model?.provider,
          "gen_ai.request.model": ctx.model?.id,
          "pi.prompt.trigger": trigger,
        },
      },
      ROOT_CONTEXT,
    );

    const prompt: Prompt = {
      span,
      context: trace.setSpan(ROOT_CONTEXT, span),
      id,
      runs: 0,
      hasContext: false,
      lastChatError: undefined,
      totals: {
        chats: 0,
        tools: 0,
        toolErrors: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0,
      },
    };

    this.#prompt = prompt;
    this.#contextIsNew = true;

    return prompt;
  }

  #endPrompt(attributes: Attributes): void {
    const prompt = this.#prompt;

    if (!prompt) return;

    const { totals } = prompt;

    prompt.span.setAttributes({
      ...attributes,
      "pi.agent.runs": prompt.runs,
      "pi.agent.chats.count": totals.chats,
      "pi.agent.tools.count": totals.tools,
      "pi.agent.tools.error.count": totals.toolErrors,
      "pi.agent.usage.input_tokens.total": totals.inputTokens,
      "pi.agent.usage.output_tokens.total": totals.outputTokens,
      "pi.agent.usage.cache_read.input_tokens.total": totals.cacheReadTokens,
      "pi.agent.usage.cache_creation.input_tokens.total": totals.cacheCreationTokens,
      "pi.agent.cost.usd.total": totals.costUsd,
    });
    prompt.span.end(this.#now());
    this.#prompt = undefined;
    // A tool result message that did not come before the prompt ended will not come.
    this.#toolCalls.clear();
    this.#useNextTelemetry();
  }

  /** Changes to the waiting telemetry, and flushes and stops the telemetry in use. */
  #useNextTelemetry(): void {
    const next = this.#nextTelemetry;

    if (!next) return;

    this.#replacedTelemetryStops.push(this.#telemetry.shutdown(SHUTDOWN_BOUND_MS));
    this.#telemetry = next;
    this.#instruments = instrumentsOf(next);
    this.#nextTelemetry = undefined;
  }

  #endChat(message: AssistantMessage): void {
    const chat = this.#chat;

    if (!chat) return;

    const { usage } = message;
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    const errorText = message.errorMessage ?? message.stopReason;
    const inputTokens = inputTokensWithCache(usage);
    const endedAt = this.#now();
    const timeToFirstChunkMs = chat.firstChunkAt === undefined ? undefined : chat.firstChunkAt - chat.startedAt;
    const output = this.#content(() => ({ "gen_ai.output.messages": outputMessagesJson(message) }));
    const context = trace.setSpan(ROOT_CONTEXT, chat.span);
    const callFields = { model: message.model, attempt: this.#prompt?.runs, duration_ms: message.durationMs ?? endedAt - chat.startedAt };

    chat.span.updateName(`chat ${message.model}`);
    chat.span.setAttributes({
      "gen_ai.provider.name": message.provider,
      "gen_ai.request.model": message.model,
      "gen_ai.response.model": message.responseModel ?? message.model,
      "gen_ai.response.id": message.responseId,
      "gen_ai.response.finish_reasons": [FINISH_REASONS[message.stopReason]],
      "gen_ai.response.time_to_first_chunk": timeToFirstChunkMs === undefined ? undefined : timeToFirstChunkMs / 1000,
      "gen_ai.usage.input_tokens": inputTokens,
      "gen_ai.usage.output_tokens": usage.output,
      "gen_ai.usage.cache_read.input_tokens": usage.cacheRead,
      "gen_ai.usage.cache_creation.input_tokens": usage.cacheWrite,
      "gen_ai.usage.reasoning.output_tokens": usage.reasoning,
      "pi.cost.usd": usage.cost.total,
      "pi.thinking_level": message.thinkingLevel,
      "http.response.status_code": chat.statusCode,
      ...spanContent({ ...this.#chatInput(chat), ...output }),
    });

    if (failed) {
      chat.span.setAttribute("error.type", message.stopReason);
      chat.span.setStatus({ code: SpanStatusCode.ERROR, message: errorText });
    }

    if (message.stopReason === "error") {
      this.#emit("api_error", context, { ...callFields, error: errorText, status_code: chat.statusCode });
    } else {
      this.#emit("api_request", context, {
        ...callFields,
        ...usageFields(usage),
        ttft_ms: timeToFirstChunkMs,
        request_id: message.responseId,
        effort: message.thinkingLevel,
      });
    }

    this.#emit("assistant_response", context, { model: message.model, stop_reason: message.stopReason }, output);
    this.#recordUsage({ name: "chat", provider: message.provider, model: message.model }, usage);

    if (this.#prompt) {
      const { totals } = this.#prompt;

      this.#prompt.lastChatError = message.stopReason === "error" ? errorText : undefined;
      totals.chats += 1;
      totals.inputTokens += inputTokens;
      totals.outputTokens += usage.output;
      totals.cacheReadTokens += usage.cacheRead;
      totals.cacheCreationTokens += usage.cacheWrite;
      totals.costUsd += usage.cost.total;
    }

    chat.span.end(endedAt);
    this.#chat = undefined;
  }

  /** Ends a model call that got no assistant message. */
  #endChatEarly(end: EarlyEnd): void {
    const chat = this.#chat;

    if (!chat) return;

    markEarlyEnd(chat.span, end);
    chat.span.setAttributes(spanContent(this.#chatInput(chat)));
    chat.span.end(this.#now());
    this.#chat = undefined;
  }

  /** Ends the tool span. The call stays known until the `message_end` of its result, which emits `tool_result`. */
  #endTool(toolCall: ToolCall, isError: boolean): void {
    toolCall.span.setAttributes(spanContent(this.#content(() => toolContent(toolCall.argumentsJson, toolCall.resultJson))));
    toolCall.span.end(this.#now());

    if (this.#prompt) {
      this.#prompt.totals.tools += 1;
      this.#prompt.totals.toolErrors += isError ? 1 : 0;
    }
  }

  /** Ends a tool call that got no `tool_execution_end`. */
  #endToolEarly(toolCallId: string, end: EarlyEnd): void {
    const toolCall = this.#toolCalls.get(toolCallId);

    if (!toolCall || toolCall.resultJson !== undefined) return;

    markEarlyEnd(toolCall.span, end);
    this.#endTool(toolCall, end.error !== undefined);
    this.#toolCalls.delete(toolCallId);
  }

  /** Ends the model call and the tool calls that are still open. */
  #endOpenSpans(end: EarlyEnd): void {
    this.#endChatEarly(end);

    for (const toolCallId of this.#toolCalls.keys()) this.#endToolEarly(toolCallId, end);
  }
}
