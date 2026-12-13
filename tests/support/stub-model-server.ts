import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One scripted assistant turn: a tool call, or a final text answer. */
export type ScriptedTurn =
  | { readonly toolCall: { readonly id: string; readonly name: string; readonly arguments: string } }
  | { readonly text: string };

export interface StubModelServer {
  readonly baseUrl: string;
  readonly requestCount: () => number;
  readonly close: () => Promise<void>;
}

const USAGE = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };

interface ChatDelta {
  readonly role?: "assistant";
  readonly content?: string | null;
  readonly tool_calls?: readonly {
    readonly index: number;
    readonly id: string;
    readonly type: "function";
    readonly function: { readonly name: string; readonly arguments: string };
  }[];
}

function chunk(delta: ChatDelta, finishReason: string | null): string {
  const body = {
    id: "chatcmpl-stub",
    object: "chat.completion.chunk",
    created: 0,
    model: "stub-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };

  return `data: ${JSON.stringify(body)}\n\n`;
}

function streamFor(turn: ScriptedTurn): string {
  const usage = `data: ${JSON.stringify({ id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0, model: "stub-model", choices: [], usage: USAGE })}\n\n`;

  if ("text" in turn) {
    return `${chunk({ role: "assistant", content: turn.text }, null)}${chunk({}, "stop")}${usage}data: [DONE]\n\n`;
  }

  const call = {
    index: 0,
    id: turn.toolCall.id,
    type: "function",
    function: { name: turn.toolCall.name, arguments: turn.toolCall.arguments },
  } as const;

  return `${chunk({ role: "assistant", content: null, tool_calls: [call] }, null)}${chunk({}, "tool_calls")}${usage}data: [DONE]\n\n`;
}

/**
 * Starts a local server that speaks the OpenAI chat completions stream API.
 * Each request gets the next scripted turn.
 */
export async function startStubModelServer(turns: readonly ScriptedTurn[]): Promise<StubModelServer> {
  let requests = 0;

  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const turn = turns[requests];
      requests += 1;

      if (turn === undefined) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "the stub has no more scripted turns" } }));

        return;
      }

      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(streamFor(turn));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  // SAFETY: a server that listens on a TCP port reports an AddressInfo.
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requestCount: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}
