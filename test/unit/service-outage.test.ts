import assert from "node:assert/strict";
import { test } from "node:test";
import { NoAnswerError } from "../../src/adapters/ask.js";
import type { CodeHost, QualityGate } from "../../src/adapters/types.js";
import type { OutageService } from "../../src/store/service-outages.js";
import { FAST_LIMITS, TestNight } from "../support/night.js";

const MINUTE = 60_000;

/** What the HTTP client throws when the network failed: no answer, naming the service as out. */
const unreachable = (service: OutageService): NoAnswerError =>
  new NoAnswerError(service, "unexplained", new Error("GET /api/x failed: fetch failed: ETIMEDOUT: ENETUNREACH connect ENETUNREACH 2001:db8::1:443"), service);

/** A service that is out from the first call `from` on, until `probesDown` probes have failed. */
class Outage {
  down = false;
  calls = 0;
  readonly probes: number[] = [];

  constructor(
    private readonly night: TestNight,
    private readonly service: OutageService,
    private readonly from: number,
    private readonly probesDown: number,
  ) {}

  /** Called by the wrapped read: throws while the service is out. */
  readonly read = (): void => {
    this.calls += 1;
    if (this.calls === this.from) this.down = true;
    if (this.down) throw unreachable(this.service);
  };

  readonly ping = async (): Promise<void> => {
    this.probes.push(this.night.adapters.clock.now().getTime());
    if (this.probes.length <= this.probesDown) throw unreachable(this.service);
    this.down = false;
  };
}

function sonarOut(night: TestNight, from: number, probesDown: number): Outage {
  const outage = new Outage(night, "SonarQube", from, probesDown);
  const real = night.adapters.gate;
  const gate: QualityGate = {
    ...real,
    read: async (target) => {
      outage.read();
      return real.read(target);
    },
    ping: outage.ping,
  };
  night.adapters = { ...night.adapters, gate };
  return outage;
}

function githubOut(night: TestNight, from: number, probesDown: number): Outage {
  const outage = new Outage(night, "GitHub", from, probesDown);
  const host: CodeHost = night.adapters.codeHost;
  const pullRequest = host.pullRequest.bind(host);
  Object.assign(host, {
    pullRequest: async (number: number) => {
      outage.read();
      return pullRequest(number);
    },
    ping: outage.ping,
  });
  return outage;
}

const states = (night: TestNight, issue = "AZ-1"): string[] =>
  night.events("job.state").filter(({ job_id: job }) => job?.startsWith(`${issue}.`)).map(({ data }) => String(data?.["state"]));

test("a SonarQube outage is waited out: the job keeps its state, is not parked, and carries on when a probe answers", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const outage = sonarOut(night, 1, 2);
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["MERGED", null]]);
  assert.ok(!states(night).includes("PARKED"));
  assert.equal(states(night).filter((state) => state === "PLANNED").length, 1, "the job never went back: it had pushed");
  assert.equal(Object.keys(night.world.state.branches).length, 1, "the branch was pushed once");

  const [started, ...more] = night.events("outage.started");
  assert.equal(more.length, 0);
  assert.equal(started?.data?.["service"], "SonarQube");
  assert.equal(started?.result, "SonarQube is not answering; the crew is waiting and will carry on by itself");
  assert.equal(started?.critical, undefined, "an outage is no critical line");
  const [ended] = night.events("outage.ended");
  assert.deepEqual([ended?.data?.["service"], ended?.data?.["probes"]], ["SonarQube", 3]);
  assert.equal(typeof ended?.data?.["minutes"], "number");
  assert.equal(night.events("outage.probe").length, 2);

  // The pauses grow, with jitter: about 1, 2, then 5 minutes.
  const [first, second, third] = outage.probes;
  const startedAt = Date.parse(String(started?.data?.["since"]));
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  const gaps = [first - startedAt, second - first, third - second];
  for (const [index, step] of FAST_LIMITS.serviceProbeMs.slice(0, 3).entries()) {
    const gap = gaps[index] ?? 0;
    assert.ok(gap >= step * 0.8 - 1_000 && gap <= step * 1.2 + 1_000, `probe ${index + 1} came ${gap} ms after the one before`);
  }
  assert.deepEqual(FAST_LIMITS.serviceProbeMs, [1 * MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE]);

  // The report: the summary line, What went wrong, Night health and the time spent waiting apart from working.
  const report = night.report();
  assert.match(report, /SonarQube did not answer for \d+ minutes?; the crew waited and carried on/u);
  assert.match(report, /SonarQube did not answer for [^,]+, from \d\d:\d\d to \d\d:\d\d \(UTC\); the crew waited and carried on\./u);
  assert.match(report, /SonarQube not answering: \d+ min, from \d\d:\d\d to \d\d:\d\d \(UTC\)\./u);
  assert.match(report, /waited out SonarQube or GitHub outages /u);
});

test("a GitHub outage after the pull request opened keeps PR_OPEN, opens no second one and merges once it answers", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  githubOut(night, 1, 1);
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED"]);
  assert.equal(night.world.state.pullRequests.length, 1, "one pull request");
  assert.equal(night.world.calls("merge").length, 1, "one merge");
  const after = states(night).slice(states(night).indexOf("PR_OPEN"));
  assert.deepEqual(after, ["PR_OPEN", "MERGED"]);
  assert.equal(night.events("outage.started")[0]?.data?.["service"], "GitHub");
  assert.equal(night.events("outage.ended").length, 1);
});

test("three jobs in a row that came back for an outage never open the circuit", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {}, 3: {} });
  const real = night.adapters.gate;
  let probes = 0;
  // Each job's first read finds SonarQube out, and the first probe after it answers.
  const outOnce = new Set<string>();
  let down = false;
  const gate: QualityGate = {
    ...real,
    read: async (target) => {
      if (down || !outOnce.has(target.sha)) {
        outOnce.add(target.sha);
        down = true;
        throw unreachable("SonarQube");
      }
      return real.read(target);
    },
    ping: async () => {
      probes += 1;
      down = false;
    },
  };
  night.adapters = { ...night.adapters, gate };
  assert.equal(FAST_LIMITS.circuitBreaks, 3);
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.events("outage.started").length, 3);
  assert.equal(probes, 3);
  assert.deepEqual(night.jobs().map(({ state }) => state), ["MERGED", "MERGED", "MERGED"]);
});

test("a GitHub rate limit is an outage that waits for the named reset, is never parked, and the job merges after it, also when it comes back", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const host: CodeHost = night.adapters.codeHost;
  const pullRequest = host.pullRequest.bind(host);
  const resets: number[] = [];
  let calls = 0;
  let limited = false;
  let episodes = 0;
  Object.assign(host, {
    pullRequest: async (number: number) => {
      calls += 1;
      // Limited twice for the same job, each time until a probe: a limit is never "answered the probes, then no answer again".
      if (!limited && episodes < 2) {
        limited = true;
        episodes += 1;
        resets.push(night.adapters.clock.now().getTime() + 40 * MINUTE);
      }
      if (limited) {
        throw new NoAnswerError("GitHub", "unexplained", new Error("GET /repos/o/r/pulls/1 was still limited after 3 waits"), "GitHub", { until: resets.at(-1) });
      }
      return pullRequest(number);
    },
    ping: async () => {
      limited = false;
    },
  });
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ state, park }) => [state, park]), [["MERGED", null]]);
  const started = night.events("outage.started");
  assert.equal(started.length, 2, `outage.started lines, after ${calls} pull request reads`);
  assert.match(String(started[0]?.result), /^GitHub limits the crew's requests; the crew is waiting until /u);
  assert.equal(started[0]?.data?.["limited"], true);
  const waits = night.events("outage.wait").filter(({ data }) => data?.["reset"] === true);
  assert.equal(waits.length, 2, "each wait goes to the named reset");
  assert.ok(Date.parse(String(waits[0]?.data?.["until"])) >= (resets[0] ?? 0), "never before the reset");
});

test("a refusal or an answer that cannot be used parks the job as today, with no outage", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  const gate: QualityGate = {
    ...night.adapters.gate,
    read: async () => {
      throw new NoAnswerError("SonarQube", "unexplained", new Error("GET /api/x answered 404"));
    },
  };
  night.adapters = { ...night.adapters, gate };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ park }) => park), ["gate_unavailable"]);
  assert.equal(night.events("outage.started").length, 0);
});

test("a service that answers the probes but gives the same job no answer again parks it, and that counts toward the circuit's cool-down", async (t) => {
  const night = TestNight.with(t, { 1: {}, 2: {}, 3: {}, 4: {} });
  const gate: QualityGate = {
    ...night.adapters.gate,
    read: async () => {
      throw unreachable("SonarQube");
    },
    ping: async () => undefined,
  };
  night.adapters = { ...night.adapters, gate };
  assert.equal(await night.run(), "window_closed");
  assert.deepEqual(night.jobs().map(({ park }) => park), ["gate_unavailable", "gate_unavailable", "gate_unavailable", "gate_unavailable"]);
  assert.equal(night.events("outage.started").length, 4, "each job waited once");
  const [cooldown] = night.events("circuit.cooldown");
  assert.match(String(cooldown?.data?.["reason"]), /an outside service that answers/);
  assert.match(String(cooldown?.result), /the crew starts no job for 20 minutes, until .*, then carries on$/u);
  assert.match(String(night.events("job.state").find(({ data }) => data?.["park"] === "gate_unavailable")?.data?.["note"]), /answered the probes but gave this job no answer again/);
});

test("an outage that lasts to the window's end drains the night at the window, never circuit_open", async (t) => {
  const night = TestNight.with(t, { 1: {} });
  sonarOut(night, 1, Number.POSITIVE_INFINITY);
  assert.equal(await night.run(), "window_closed");
  assert.equal(night.events("outage.started").length, 1);
  assert.equal(night.events("outage.ended").length, 0);
  assert.deepEqual(night.jobs().map(({ park }) => park), [null], "the job is not parked");
  assert.ok(night.events("outage.probe").length >= 5);
  assert.match(night.report(), /SonarQube did not answer from \d\d:\d\d to the end at \d\d:\d\d \(UTC\)/u);
});
