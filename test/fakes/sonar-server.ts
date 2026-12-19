import type { TestContext } from "node:test";
import { FakeHttp, sendJson, TEST_TOKEN, type Recorded } from "../support/fake-http.js";

export const PROJECT = "owner_library";
/** The main branch's name in SonarQube. The empty name in the state is main. */
export const SONAR_MAIN = "master";
/** The analysis date the branch list gives every analysed branch. */
export const ANALYSIS_DATE = "2026-12-18T11:13:52+0000";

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
  /** The open issues new on each short branch. A search on a branch lists only these, never main's. */
  branchIssues: Record<string, FakeSonarIssue[]>;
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
  readonly state: FakeSonarState = { issues: [], analyses: { "": ["main-1"] }, gates: { "": { status: "OK", conditions: [] } }, branchIssues: {} };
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
    if (url.pathname === "/api/issues/search") return respond(200, this.issues(params, branch));
    if (url.pathname === "/api/project_analyses/search") {
      if (branch !== "" && branch !== SONAR_MAIN) return respond(400, { errors: [{ msg: `Branch '${branch}' is not of type LONG` }] });
      const analyses = this.state.analyses[""];
      if (analyses === undefined) return respond(404, { errors: [{ msg: `Branch '${branch}' not found` }] });
      return respond(200, { paging: { pageIndex: 1, pageSize: 1, total: analyses.length }, analyses: analyses.slice(-1).map((revision) => ({ key: `A-${revision}`, revision })) });
    }
    if (url.pathname === "/api/project_branches/list") {
      if (params.get("project") !== PROJECT) return respond(404, { errors: [{ msg: `Project '${params.get("project") ?? ""}' not found` }] });
      return respond(200, { branches: this.branches() });
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      const gate = this.state.gates[branch];
      if (gate === undefined) return respond(404, { errors: [{ msg: "not found" }] });
      return respond(200, { projectStatus: gate });
    }
    respond(404, { errors: [{ msg: "unknown" }] });
  }

  /** Main first, as LONG, then every other analysed branch as SHORT, merged into main. */
  private branches(): unknown[] {
    const entry = (name: string, key: string): Record<string, unknown> => {
      const newest = this.state.analyses[key]?.at(-1);
      const gate = this.state.gates[key];
      return {
        name,
        ...(key === "" ? { isMain: true, type: "LONG" } : { isMain: false, type: "SHORT", mergeBranch: SONAR_MAIN }),
        ...(gate === undefined ? {} : { status: { qualityGateStatus: gate.status, bugs: 0, vulnerabilities: 0, codeSmells: 0 } }),
        ...(newest === undefined ? {} : { analysisDate: ANALYSIS_DATE, commit: { sha: newest } }),
      };
    };
    const others = Object.keys(this.state.analyses).filter((key) => key !== "" && key !== SONAR_MAIN);
    return [entry(SONAR_MAIN, ""), ...others.map((key) => entry(key, key))];
  }

  /** `componentKeys` is the project, or one file as `project:path`. A branch other than main lists its new issues only. */
  private issues(params: URLSearchParams, branch: string): unknown {
    const key = params.get("issues");
    const components = params.get("componentKeys");
    const pool = branch === "" || branch === SONAR_MAIN ? this.state.issues : (this.state.branchIssues[branch] ?? []);
    const inComponent = ({ component }: FakeSonarIssue): boolean => component === components || component.startsWith(`${components}:`);
    const matching = key === null ? pool.filter(inComponent) : pool.filter((issue) => issue.key === key);
    const size = Number(params.get("ps") ?? 100);
    const page = Number(params.get("p") ?? 1);
    const total = matching.length;
    return { total, p: page, ps: size, paging: { pageIndex: page, pageSize: size, total }, issues: matching.slice((page - 1) * size, page * size) };
  }
}
