import type { TestContext } from "node:test";
import type { Webhooks } from "../../src/notify/slack.js";
import { FakeHttp } from "../support/fake-http.js";

/** `ok` takes every message, `fail` answers 500, `slow` answers 429 with Retry-After, `hang` never answers. */
export type SlackMode = "ok" | "fail" | "slow" | "hang";

export interface Block {
  readonly type: string;
  readonly text?: { readonly type?: string; readonly text: string; readonly emoji?: boolean };
  readonly elements?: readonly { readonly text: string }[];
  readonly fields?: readonly { readonly text: string }[];
}
export interface Received {
  readonly route: string;
  readonly body: { readonly text: string; readonly blocks: readonly Block[]; readonly attachments?: readonly { readonly color: string; readonly blocks: readonly Block[] }[] };
}

/** Incoming webhooks on 127.0.0.1, one path per route, as Slack's are. */
export class FakeSlack {
  mode: SlackMode = "ok";
  private readonly taken: Received[] = [];

  private constructor(readonly http: FakeHttp) {}

  static async start(t: TestContext, mode: SlackMode = "ok"): Promise<FakeSlack> {
    let fake: FakeSlack | undefined;
    const http = await FakeHttp.start(t, (request, response) => {
      const current = fake?.mode ?? mode;
      if (current === "hang") return;
      if (current === "fail") {
        response.writeHead(500).end("internal_error");
      } else if (current === "slow") {
        response.writeHead(429, { "Retry-After": "90" }).end("rate_limited");
      } else if (!request.url.startsWith("/services/test-only/")) {
        response.writeHead(404).end("no_service");
      } else {
        fake?.taken.push({ route: request.url.split("/").at(-1) ?? "", body: JSON.parse(request.body) as Received["body"] });
        response.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      }
    });
    fake = new FakeSlack(http);
    fake.mode = mode;
    return fake;
  }

  webhooks(): Webhooks {
    return { critical: `${this.http.origin}/services/test-only/critical`, report: `${this.http.origin}/services/test-only/report` };
  }

  /** The messages it took, in order. A refused or unanswered one is not here. */
  received(): Received[] {
    return [...this.taken];
  }
}

/** The header, then the blocks of the coloured attachment. */
export const blocksOf = ({ body }: Pick<Received, "body">): Block[] => [...body.blocks, ...(body.attachments ?? []).flatMap(({ blocks }) => blocks)];
/** The text of the first section with text, wherever it is. */
export const sectionOf = (received: Pick<Received, "body">): string => blocksOf(received).find(({ type, text }) => type === "section" && text !== undefined)?.text?.text ?? "";
