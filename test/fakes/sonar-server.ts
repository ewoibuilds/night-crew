import type { TestContext } from "node:test";
import { FakeHttp, sendJson, TEST_TOKEN, type Recorded } from "../support/fake-http.js";

export const PROJECT = "owner_library";

export interface FakeSonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly hash?: string;
  readonly issueStatus: string;
  readonly impacts: readonly unknown[];
}

export interface FakeGate {
  readonly status: string;
  readonly conditions: readonly unknown[];
}

export interface FakeSonarState {
  issues: FakeSonarIssue[];
  /** The analysed commits of each branch, newest last. The empty name is main. */
  analyses: Record<string, string[]>;
  /** The gate of each branch's newest analysis. The empty name is main. */
  gates: Record<string, FakeGate>;
}

export const sonarIssue = (number: number, extra: Partial<FakeSonarIssue> = {}): FakeSonarIssue => ({
  key: `AZ-${number}`,
  rule: "python:S1481",
  severity: "MINOR",
  component: `${PROJECT}:library/module_${number}.py`,
  line: number,
  message: "Remove the unused local variable.",
  hash: `hash-${number}`,
  issueStatus: "OPEN",
  impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }],
  ...extra,
});

/** Answers a request itself, or returns false to let the fake answer. */
export type Interceptor = (request: Recorded, params: URLSearchParams, respond: (status: number, body: unknown, headers?: Record<string, string>) => void) => boolean;

/** SonarQube Cloud's read API on 127.0.0.1, with the field names read from the live API. */
export class FakeSonar {
  readonly state: FakeSonarState = { issues: [], analyses: { "": ["main-1"] }, gates: { "": { status: "OK", conditions: [] } } };
  intercept: Interceptor = () => false;

  private constructor(readonly http: FakeHttp) {}

  static async start(t: TestContext): Promise<FakeSonar> {
    let fake: FakeSonar | undefined;
    const http = await FakeHttp.start(t, (request, response) => fake?.answer(request, (status, body, headers) => sendJson(response, status, body, headers)));
    fake = new FakeSonar(http);
    return fake;
  }

  get origin(): string {
    return this.http.origin;
  }

  private answer(request: Recorded, respond: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    const url = new URL(request.url, this.origin);
    const params = url.searchParams;
    if (this.intercept(request, params, respond)) return;
    if (request.headers.authorization !== `Bearer ${TEST_TOKEN}`) return respond(401, { errors: [{ msg: "Not authorized" }] });
    const branch = params.get("branch") ?? "";
    if (url.pathname === "/api/issues/search") return respond(200, this.issues(params));
    if (url.pathname === "/api/project_analyses/search") {
      const analyses = this.state.analyses[branch];
      if (analyses === undefined) return respond(404, { errors: [{ msg: `Branch '${branch}' not found` }] });
      return respond(200, { paging: { pageIndex: 1, pageSize: 1, total: analyses.length }, analyses: analyses.slice(-1).map((revision) => ({ key: `A-${revision}`, revision })) });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      const gate = this.state.gates[branch];
      if (gate === undefined) return respond(404, { errors: [{ msg: "not found" }] });
      return respond(200, { projectStatus: gate });
    }
    respond(404, { errors: [{ msg: "unknown" }] });
  }

  private issues(params: URLSearchParams): unknown {
    const key = params.get("issues");
    const matching = key === null ? this.state.issues.filter(({ component }) => component.startsWith(`${params.get("componentKeys")}:`)) : this.state.issues.filter((issue) => issue.key === key);
    const size = Number(params.get("ps") ?? 100);
    const page = Number(params.get("p") ?? 1);
    const total = matching.length;
    return { total, p: page, ps: size, paging: { pageIndex: page, pageSize: size, total }, issues: matching.slice((page - 1) * size, page * size) };
  }
}
