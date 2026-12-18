import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

/** Made up, and shaped like no real token, so the secret scanner stays quiet. */
export const TEST_TOKEN = "not-a-real-token-for-the-tests";

export interface Recorded {
  readonly method: string;
  /** The path and the query, as the server saw them. */
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  /** The body as sent, for binary bodies such as a git pack. */
  readonly bytes: Buffer;
}

export type Handler = (request: Recorded, response: ServerResponse, raw: IncomingMessage) => void | Promise<void>;

export function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

/** A server on 127.0.0.1 that records every request. No test touches the network. */
export class FakeHttp {
  readonly requests: Recorded[] = [];
  origin = "";

  private constructor(public handler: Handler) {}

  static async start(t: TestContext, handler: Handler): Promise<FakeHttp> {
    const fake = new FakeHttp(handler);
    const server = createServer((raw, response) => {
      const chunks: Buffer[] = [];
      raw.on("data", (chunk: Buffer) => chunks.push(chunk));
      raw.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const recorded = { method: raw.method ?? "", url: raw.url ?? "", headers: raw.headers, body: bytes.toString("utf8"), bytes };
        fake.requests.push(recorded);
        Promise.resolve(fake.handler(recorded, response, raw)).catch((error: unknown) => {
          if (!response.headersSent) sendJson(response, 599, { error: String(error) });
          else response.destroy();
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    fake.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    t.after(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    return fake;
  }

  /** The requests whose path, without the query, is this one. */
  to(path: string): Recorded[] {
    return this.requests.filter(({ url }) => url.split("?", 1)[0] === path);
  }
}
