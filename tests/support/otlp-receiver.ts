import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

interface ReceivedRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface OtlpReceiver {
  readonly url: string;
  readonly requests: ReceivedRequest[];
  readonly close: () => Promise<void>;
}

/** One span of an OTLP/JSON trace request. */
export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
}

/** One log record of an OTLP/JSON logs request. */
export interface OtlpLogRecord {
  readonly traceId?: string;
  readonly spanId?: string;
  readonly eventName?: string;
  readonly body?: { readonly stringValue?: string };
  readonly attributes?: readonly { readonly key: string; readonly value: { readonly stringValue?: string } }[];
}

/** Starts a local server that accepts OTLP over HTTP and keeps every request. */
export async function startOtlpReceiver(): Promise<OtlpReceiver> {
  const requests: ReceivedRequest[] = [];

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];

    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const contentType = request.headers["content-type"] ?? "application/json";

      requests.push({ path: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks) });
      // An empty protobuf message and an empty JSON object are both a full success response.
      response.writeHead(200, { "content-type": contentType });
      response.end(contentType === "application/json" ? "{}" : "");
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  // SAFETY: a server that listens on a TCP port reports an AddressInfo.
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

function requestsTo(receiver: OtlpReceiver, path: string): ReceivedRequest[] {
  return receiver.requests.filter((request) => request.path === path);
}

/** Every span that the receiver got as OTLP/JSON. */
export function receivedSpans(receiver: OtlpReceiver): OtlpSpan[] {
  return requestsTo(receiver, "/v1/traces").flatMap((request) => {
    const body: { resourceSpans?: { scopeSpans?: { spans?: OtlpSpan[] }[] }[] } = JSON.parse(request.body.toString("utf8"));

    return (body.resourceSpans ?? []).flatMap((resource) => (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []));
  });
}

/** Every log record that the receiver got as OTLP/JSON. */
export function receivedLogRecords(receiver: OtlpReceiver): OtlpLogRecord[] {
  return requestsTo(receiver, "/v1/logs").flatMap((request) => {
    const body: { resourceLogs?: { scopeLogs?: { logRecords?: OtlpLogRecord[] }[] }[] } = JSON.parse(request.body.toString("utf8"));

    return (body.resourceLogs ?? []).flatMap((resource) => (resource.scopeLogs ?? []).flatMap((scope) => scope.logRecords ?? []));
  });
}
