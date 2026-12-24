import type { IncomingMessage, ServerResponse } from 'node:http';
import { GatewayHttpError } from './errors.ts';
import { withSlot, type AsyncSemaphore } from './queue.ts';
import type { ProxyRequest, WebVpnProxy } from './proxy.ts';
import { buildSseEvents, errorEvent, openingChunk } from './sse.ts';
import { isAbortError } from './util.ts';

export interface ChatStreamParams {
  request: IncomingMessage;
  response: ServerResponse;
  chatBody: any;
  pathWithSearch: string;
  proxy: WebVpnProxy;
  semaphore: AsyncSemaphore;
  signal: AbortSignal;
  log: (message: string) => void;
  onError: (message: string) => void;
}

const KEEPALIVE_MS = 2000;

/**
 * Serves a streaming chat request from a non-streamed upstream call. Nothing is
 * written until the WebVPN ticket is known to work: a failed login is then
 * reported as a plain HTTP error, which clients surface, instead of an in-band
 * SSE event, which most of them drop. Once the headers are sent the stream stays
 * open with keepalive comments until the upstream has answered.
 */
export async function bridgeChatStream(params: ChatStreamParams): Promise<void> {
  const { request, response, chatBody, pathWithSearch, proxy, semaphore, signal } = params;
  const includeUsage = Boolean(chatBody?.stream_options?.include_usage);
  const upstreamChat = { ...chatBody, stream: false };
  delete upstreamChat.stream_options;
  const proxyRequest: ProxyRequest = {
    method: 'POST',
    pathWithSearch,
    headers: request.headers,
    body: null,
    jsonBody: upstreamChat,
  };

  await withSlot(
    semaphore,
    async () => {
      await proxy.prepare(signal);

      response.on('error', () => {
        // The client went away in the middle of a write.
      });
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const write = (chunk: Buffer | string): void => {
        if (signal.aborted || response.writableEnded || response.destroyed) return;
        response.write(chunk);
      };
      // A first data event right away tells clients the stream is alive while the upstream generates.
      write(openingChunk(chatBody?.model));
      const heartbeat = setInterval(() => write(': keepalive\n\n'), KEEPALIVE_MS);

      const fail = (message: string, type: string): void => {
        params.onError(message);
        write(errorEvent(message, type));
        write('data: [DONE]\n\n');
      };

      try {
        const upstream = await proxy.execute(proxyRequest, signal);
        if (upstream.status !== 200) {
          const detail = upstream.body.toString('utf8', 0, 1000).replace(/\s+/g, ' ');
          fail(`Upstream HTTP ${upstream.status}: ${detail}`, 'upstream_error');
          return;
        }

        let data: any;
        try {
          data = JSON.parse(upstream.body.toString('utf8'));
        } catch {
          fail('Upstream returned invalid JSON', 'upstream_error');
          return;
        }
        if (data?.error) {
          fail(String(data.error.message || JSON.stringify(data.error)), 'upstream_error');
          return;
        }
        for (const event of buildSseEvents(data, includeUsage)) {
          if (signal.aborted) return;
          write(event);
        }
      } catch (error) {
        if (isAbortError(error)) return;
        const message = error instanceof Error ? error.message : String(error);
        fail(message, error instanceof GatewayHttpError ? error.code : 'gateway_error');
      } finally {
        clearInterval(heartbeat);
        if (!response.destroyed && !response.writableEnded) response.end();
      }
    },
    signal,
  );
}
