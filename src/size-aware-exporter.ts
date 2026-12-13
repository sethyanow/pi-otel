import type { Attributes } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";

import { sendable } from "./content.ts";

/** The part of a span exporter and of a log record exporter that this wrapper uses. */
interface BatchExporter<Item> {
  export(batch: Item[], done: (result: ExportResult) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
}

interface SizeAwareExporter<Item> extends BatchExporter<Item> {
  forceFlush(): Promise<void>;
}

// VictoriaTraces rejects a trace request over 32 MiB. Half of that leaves room for the attributes that are not content.
// Log requests use the same size. A log request can be larger, because the collector takes 64 MiB.
const REQUEST_CONTENT_BYTES = 16 * 1024 * 1024;

/** The record with other attributes. The record itself stays as it is, because its processor still holds it. */
function withAttributes<Item extends { readonly attributes: Attributes }>(record: Item, attributes: Attributes): Item {
  return attributes === record.attributes ? record : Object.create(record, { attributes: { value: attributes, enumerable: true } });
}

function requestsOf<Item extends { readonly attributes: Attributes }>(batch: readonly Item[]): Item[][] {
  const requests: Item[][] = [];
  let request: Item[] = [];
  let requestBytes = 0;

  for (const record of batch) {
    const { attributes, contentBytes } = sendable(record.attributes);

    if (request.length > 0 && requestBytes + contentBytes > REQUEST_CONTENT_BYTES) {
      requests.push(request);
      request = [];
      requestBytes = 0;
    }

    request.push(withAttributes(record, attributes));
    requestBytes += contentBytes;
  }

  if (request.length > 0) requests.push(request);

  return requests;
}

/**
 * Wraps a span exporter or a log record exporter.
 * It sends each batch as requests of at most 16 MiB of content, one after the other.
 * A record with more content than that goes out alone.
 * A record that is too large for the collector gets a marker in place of its content.
 */
export function sizeAware<Item extends { readonly attributes: Attributes }>(inner: BatchExporter<Item>): SizeAwareExporter<Item> {
  return {
    export(batch, done) {
      const requests = requestsOf(batch);
      let failure: ExportResult | undefined;

      const sendFrom = (index: number): void => {
        const request = requests[index];

        if (request === undefined) {
          done(failure ?? { code: ExportResultCode.SUCCESS });

          return;
        }

        inner.export(request, (result) => {
          if (result.code === ExportResultCode.FAILED) failure ??= result;

          sendFrom(index + 1);
        });
      };

      sendFrom(0);
    },
    shutdown: () => inner.shutdown(),
    forceFlush: async () => {
      await inner.forceFlush?.();
    },
  };
}
