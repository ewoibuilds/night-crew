import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CredentialError, NoAnswerError } from "../../src/adapters/ask.js";
import { createServer } from "node:net";
import { describeError, HttpClient, isObject, limitedText, type HttpClientOptions, type HttpLimited, type HttpRetry } from "../../src/adapters/http.js";
import { createMask } from "../../src/runlog/mask.js";
import { ManualClock } from "../support/clock.js";
import { FakeHttp, sendJson, TEST_TOKEN, type Handler } from "../support/fake-http.js";

interface Setup {
  readonly fake: FakeHttp;
  readonly client: HttpClient;
  readonly clock: ManualClock;
  readonly stop: AbortController;
}

async function setUp(t: TestContext, handler: Handler, options: Partial<HttpClientOptions> & { readonly anonymous?: boolean } = {}): Promise<Setup> {
  const fake = await FakeHttp.start(t, handler);
  const clock = new ManualClock();
  const stop = new AbortController();
  const { anonymous = false, ...rest } = options;
  const client = new HttpClient({
    origin: fake.origin,
    service: "the test service",
    ...(anonymous ? {} : { credential: { variable: "TEST_SERVICE_TOKEN", token: TEST_TOKEN } }),
    clock,
    signal: stop.signal,
    mask: createMask(),
    ...rest,
  });
  return { fake, client, clock, stop };
}

const neverAnswer: Handler = () => undefined;

function assertNoToken(text: string): void {
  assert.ok(!text.includes(TEST_TOKEN), `the token appears in: ${text}`);
}

test("the token goes only in the Authorization header", async (t) => {
  const { fake, client } = await setUp(t, (_request, response) => sendJson(response, 200, { ok: true }));
  const value = await client.getJson({ path: "/api/thing", query: { a: "b c", skip: undefined } }, isObject, "the thing");
  assert.deepEqual(value, { ok: true });
  const [request] = fake.requests;
  assert.equal(request?.url, "/api/thing?a=b+c");
  assert.equal(request?.headers.authorization, `Bearer ${TEST_TOKEN}`);
  assertNoToken(request?.url ?? "");
  assertNoToken(JSON.stringify({ ...request?.headers, authorization: "" }));
});

test("a redirect to another host is refused and never followed", async (t) => {
  const other = await FakeHttp.start(t, (_request, response) => sendJson(response, 200, { ok: true }));
  const { client, fake } = await setUp(t, (_request, response) => {
    response.writeHead(302, { Location: `${other.origin}/api/thing` });
    response.end();
  });
  const error = await client.request({ path: "/api/thing" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assert.match(error.message, /redirected to another host/);
  assert.equal(fake.requests.length, 1);
  assert.equal(other.requests.length, 0);
});

test("a redirect within the origin is followed for a read, a few times at most", async (t) => {
  const { client, fake } = await setUp(t, ({ url }, response) => {
    if (url === "/new") {
      sendJson(response, 200, { ok: true });
    } else {
      response.writeHead(url === "/loop" ? 307 : 301, { Location: url === "/loop" ? "/loop" : "/new" });
      response.end();
    }
  });
  assert.equal((await client.request({ path: "/old" })).status, 200);
  await assert.rejects(client.request({ path: "/loop" }), (error: unknown) => error instanceof NoAnswerError && /more than 3 times/.test(error.message));
  await assert.rejects(client.request({ method: "POST", path: "/old", json: {} }), NoAnswerError);
  assert.equal(fake.to("/loop").length, 4);
});

test("a path cannot leave the origin", async (t) => {
  const { client, fake } = await setUp(t, (_request, response) => sendJson(response, 200, {}));
  await assert.rejects(client.request({ path: "//evil.example/x" }), /must start with one/);
  await assert.rejects(client.request({ path: "https://evil.example/x" }), /must start with one/);
  assert.equal(fake.requests.length, 0);
});

test("a request that takes too long is no answer", async (t) => {
  const { client } = await setUp(t, neverAnswer, { timeoutMs: 200 });
  const error = await client.request({ path: "/slow" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assert.match(error.message, /took longer than 200 ms/);
});

test("the crew's stop ends a request at once, and is not taken for no answer", async (t) => {
  const { client, stop } = await setUp(t, neverAnswer);
  const pending = client.request({ path: "/slow" });
  setTimeout(() => stop.abort(new Error("the crew stops")), 50);
  const error = await pending.catch((caught: unknown) => caught);
  assert.ok(!(error instanceof NoAnswerError));
  assert.match(String(error), /the crew stops/);
  await assert.rejects(client.request({ path: "/slow" }), /the crew stops/);
});

for (const status of [502, 503, 504]) {
  test(`a GET that answers ${status} is tried 3 more times with jittered pauses, then is an outage`, async (t) => {
    const retries: HttpRetry[] = [];
    const { client, fake, clock } = await setUp(t, (_request, response) => sendJson(response, status, { error: `down ${TEST_TOKEN}` }), {
      random: () => 0.5,
      onRetry: (retry) => retries.push(retry),
    });
    const error = await client.request({ path: "/x", query: { secret: "in-the-query" } }).catch((caught: unknown) => caught);
    assert.ok(error instanceof NoAnswerError && error.message.includes(String(status)));
    assert.equal(error.outage, "the test service");
    assert.equal(fake.requests.length, 4);
    assert.equal(clock.monoMs(), 1_000 + 4_000 + 10_000);
    assert.deepEqual(retries.map(({ retry, of, waitMs }) => [retry, of, waitMs]), [[1, 3, 1_000], [2, 3, 4_000], [3, 3, 10_000]]);
    for (const retry of retries) {
      assert.equal(retry.service, "the test service");
      assert.equal(retry.label, "/x");
      assert.doesNotMatch(JSON.stringify(retry), /in-the-query|secret|Bearer/);
      assertNoToken(JSON.stringify(retry));
      assert.match(retry.error, new RegExp(`GET /x answered ${status}`));
    }
  });

  test(`a POST or a PUT that answers ${status} is never sent again`, async (t) => {
    const { client, fake } = await setUp(t, (_request, response) => sendJson(response, status, { error: "down" }), { random: () => 0 });
    for (const method of ["POST", "PUT"] as const) {
      const error = await client.request({ method, path: "/merge", json: {} }).catch((caught: unknown) => caught);
      assert.ok(error instanceof NoAnswerError);
      assert.equal(error.outage, "the test service");
    }
    assert.equal(fake.requests.length, 2);
  });
}

test("a 500 is an outage of the service, and it is not tried again", async (t) => {
  const { client, fake } = await setUp(t, (_request, response) => sendJson(response, 500, { error: "bug" }));
  const error = await client.request({ path: "/x" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assert.equal(error.outage, "the test service");
  assert.equal(fake.requests.length, 1);
});

test("a refusal or an answer that cannot be read is no outage and is not tried again", async (t) => {
  const { client, fake } = await setUp(t, ({ url }, response) => (url === "/text" ? sendJson(response, 200, "not an object") : sendJson(response, 404, {})));
  const refused = await client.request({ path: "/gone" }).catch((caught: unknown) => caught);
  assert.ok(refused instanceof NoAnswerError);
  assert.equal(refused.outage, undefined);
  const unread = await client.getJson({ path: "/text" }, isObject, "the thing").catch((caught: unknown) => caught);
  assert.ok(unread instanceof NoAnswerError);
  assert.equal(unread.outage, undefined);
  assert.equal(fake.requests.length, 2);
});

test("a GET that fails at the network level is tried again and returns the answer that came", async (t) => {
  const { client, fake } = await setUp(t, (_request, response) => sendJson(response, 200, { ok: true }), { random: () => 0 });
  const real = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, "fetch", (...args: Parameters<typeof fetch>) => {
    calls += 1;
    if (calls <= 2) return Promise.reject(everyAddressFailed(connectError("ENETUNREACH", "2001:db8::1")));
    return real(...args);
  });
  assert.equal((await client.request({ path: "/x" })).status, 200);
  assert.equal(calls, 3);
  assert.equal(fake.requests.length, 1);
});

test("a retry never goes past the request's deadline", async (t) => {
  const { client, fake, clock } = await setUp(t, (_request, response) => sendJson(response, 503, {}), { random: () => 1 });
  await assert.rejects(client.request({ path: "/x", deadlineMs: 10_500 }), NoAnswerError);
  // 2 s, then 8 s would end 10 s in, with less than a second of the deadline left for the third try.
  assert.equal(fake.requests.length, 2);
  assert.equal(clock.monoMs(), 2_000);
});

test("a probe's GET is sent once", async (t) => {
  const { client, fake } = await setUp(t, (_request, response) => sendJson(response, 503, {}));
  await assert.rejects(client.request({ path: "/x", retry: false }), NoAnswerError);
  assert.equal(fake.requests.length, 1);
});

test("a stop during the pause before a retry sends nothing more", async (t) => {
  const stopping: { stop?: AbortController } = {};
  const { client, fake, stop } = await setUp(t, (_request, response) => sendJson(response, 502, {}), {
    random: () => 0.5,
    onRetry: () => stopping.stop?.abort(new Error("the crew stops")),
  });
  stopping.stop = stop;
  const error = await client.request({ path: "/x" }).catch((caught: unknown) => caught);
  assert.ok(!(error instanceof NoAnswerError));
  assert.match(String(error), /the crew stops/);
  assert.equal(fake.requests.length, 1);
});

test("a body that is not JSON or has another shape is no answer", async (t) => {
  const { client } = await setUp(t, ({ url }, response) => {
    if (url === "/text") {
      response.writeHead(200);
      response.end("<html>");
    } else {
      sendJson(response, 200, ["a list"]);
    }
  });
  await assert.rejects(client.getJson({ path: "/text" }, isObject, "the thing"), (error: unknown) => error instanceof NoAnswerError && /not JSON/.test(error.message));
  await assert.rejects(client.getJson({ path: "/list" }, isObject, "the thing"), (error: unknown) => error instanceof NoAnswerError && /expected shape/.test(error.message));
});

test("a body larger than the limit is no answer", async (t) => {
  const { client } = await setUp(t, (_request, response) => sendJson(response, 200, { text: "x".repeat(10_000) }), { maxBodyBytes: 1_000 });
  await assert.rejects(client.request({ path: "/big" }), (error: unknown) => error instanceof NoAnswerError && /more than 1000 bytes/.test(error.message));
});

for (const [status, body] of [
  [401, { message: "Bad credentials" }],
  [403, { message: "Resource not accessible by integration" }],
] as const) {
  test(`a ${status} that is not a rate limit is a credential error, never retried`, async (t) => {
    const { client, fake } = await setUp(t, (_request, response) => sendJson(response, status, body));
    const error = await client.request({ path: "/repos/o/r" }).catch((caught: unknown) => caught);
    assert.ok(error instanceof CredentialError);
    assert.match(error.message, new RegExp(`refused TEST_SERVICE_TOKEN \\(GET /repos/o/r: ${status}\\)`));
    assertNoToken(error.message);
    assert.equal(fake.requests.length, 1);
  });
}

test("without a credential, a refusal is no answer and never a credential error", async (t) => {
  const { client } = await setUp(t, (_request, response) => sendJson(response, 403, { message: "invalid_token" }), { anonymous: true });
  const error = await client.request({ method: "POST", path: "/services/a/b/c", json: {}, label: "the webhook" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assert.match(error.message, /POST the webhook answered 403/);
  assert.ok(!error.message.includes("/services/"));
});

test("a 404 is returned when the caller reads it, and is no answer otherwise", async (t) => {
  const { client } = await setUp(t, (_request, response) => sendJson(response, 404, { message: "Not Found" }));
  assert.equal(await client.getJson({ path: "/x", accept: [404] }, isObject, "the thing"), undefined);
  await assert.rejects(client.request({ path: "/x" }), NoAnswerError);
});

test("a rate limited 403 waits until the reset and then asks again", async (t) => {
  let clock: ManualClock | undefined;
  const { client, fake, clock: own } = await setUp(t, (_request, response) => {
    if (fake.requests.length > 1) return sendJson(response, 200, { ok: true });
    const reset = Math.floor((clock?.now().getTime() ?? 0) / 1000) + 90;
    sendJson(response, 403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) });
  });
  clock = own;
  const before = own.monoMs();
  assert.equal((await client.request({ path: "/x" })).status, 200);
  const waited = own.monoMs() - before;
  assert.ok(waited >= 90_000 && waited <= 92_000, `waited ${waited} ms`);
  assert.equal(fake.requests.length, 2);
});

test("a secondary rate limit without headers waits a minute", async (t) => {
  const { client, fake, clock } = await setUp(t, (_request, response) => {
    if (fake.requests.length > 1) return sendJson(response, 200, { ok: true });
    sendJson(response, 403, { message: "You have exceeded a secondary rate limit." });
  });
  assert.equal((await client.request({ path: "/x" })).status, 200);
  assert.equal(clock.monoMs(), 60_000);
});

test("Retry-After is waited for, and a wait that is too long is no answer", async (t) => {
  let retryAfter = "30";
  const { client, fake, clock } = await setUp(t, (_request, response) => {
    if (fake.requests.length % 2 === 0) return sendJson(response, 200, { ok: true });
    sendJson(response, 429, { message: "slow down" }, { "Retry-After": retryAfter });
  });
  assert.equal((await client.request({ path: "/x" })).status, 200);
  assert.equal(clock.monoMs(), 30_000);
  retryAfter = "600";
  await assert.rejects(client.request({ path: "/x" }), (error: unknown) => error instanceof NoAnswerError && /longer than 300 s/.test(error.message));
  assert.equal(fake.requests.length, 3);
  assert.equal(clock.monoMs(), 30_000);
});

test("each wait for a rate limit is one http.limited call with its status, seconds and header, and no query, token or header value", async (t) => {
  let clock: ManualClock | undefined;
  const limited: HttpLimited[] = [];
  const { client, fake, clock: own } = await setUp(
    t,
    (_request, response) => {
      const reset = Math.floor((clock?.now().getTime() ?? 0) / 1000) + 90;
      if (fake.requests.length === 1) return sendJson(response, 403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) });
      if (fake.requests.length === 2) return sendJson(response, 429, { message: "slow down" }, { "Retry-After": "30" });
      if (fake.requests.length === 3) return sendJson(response, 403, { message: "You have exceeded a secondary rate limit." });
      sendJson(response, 200, { ok: true });
    },
    { onLimited: (line) => limited.push(line) },
  );
  clock = own;
  assert.equal((await client.request({ path: "/x", query: { secret: "q" } })).status, 200);
  assert.deepEqual(
    limited.map(({ status, waitMs, header, label }) => [status, Math.ceil(waitMs / 1000), header, label]),
    [
      [403, 91, "x-ratelimit-reset", "/x"],
      [429, 30, "retry-after", "/x"],
      [403, 60, "none", "/x"],
    ],
  );
  const words = limited.map(limitedText).join("\n");
  assert.doesNotMatch(words, /secret|\?/u);
  assertNoToken(words);
});

test("a service still limited after the waits, or asking for a wait past the ceiling, is an outage of it with the reset time", async (t) => {
  let clock: ManualClock | undefined;
  let resetIn = 60;
  const { client, clock: own } = await setUp(t, (_request, response) => {
    const reset = Math.floor((clock?.now().getTime() ?? 0) / 1000) + resetIn;
    sendJson(response, 403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) });
  });
  clock = own;
  const still = await client.request({ path: "/x" }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(still instanceof NoAnswerError, String(still));
  assert.match(still.message, /still limited after 3 waits/u);
  assert.equal(still.outage, "the test service");
  assert.ok(still.limited?.until !== undefined && still.limited.until > own.now().getTime(), "the reset time is named");

  resetIn = 3_600;
  const long = await client.request({ path: "/x" }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(long instanceof NoAnswerError && long.outage === "the test service" && long.limited !== undefined, String(long));
  assert.match(long.message, /longer than 300 s/u);
  assert.ok((long.limited.until ?? 0) - own.now().getTime() > 3_000_000, "about an hour from now");
});

test("an answer that used up the rate limit makes the next request wait for the reset", async (t) => {
  let clock: ManualClock | undefined;
  const { client, fake, clock: own } = await setUp(t, (_request, response) => {
    const reset = Math.floor((clock?.now().getTime() ?? 0) / 1000) + 10;
    const headers = fake.requests.length === 1 ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } : {};
    sendJson(response, 200, { ok: true }, headers);
  });
  clock = own;
  await client.request({ path: "/x" });
  assert.equal(own.monoMs(), 0);
  await client.request({ path: "/x" });
  assert.ok(own.monoMs() >= 10_000, `waited ${own.monoMs()} ms`);
});

const connectError = (code: string, address: string): Error =>
  Object.assign(new Error(`connect ${code} ${address}:443`), { code, syscall: "connect" });

/** What Node's fetch throws when the connection failed on every address: the inner errors carry the cause. */
const everyAddressFailed = (...inner: Error[]): TypeError =>
  new TypeError("fetch failed", { cause: Object.assign(new AggregateError(inner, ""), { code: "ETIMEDOUT" }) });

test("a connection that failed on every address names each inner error and its code", () => {
  const text = describeError(everyAddressFailed(connectError("ENETUNREACH", "2001:db8::1"), connectError("ECONNREFUSED", "192.0.2.1")));
  assert.equal(text, "fetch failed: ETIMEDOUT: ENETUNREACH connect ENETUNREACH 2001:db8::1:443; ECONNREFUSED connect ECONNREFUSED 192.0.2.1:443");
});

test("an error code is named, and a long list of inner errors is kept short", () => {
  const lookup = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND sonar.example"), { code: "ENOTFOUND" }) });
  assert.equal(describeError(lookup), "fetch failed: ENOTFOUND getaddrinfo ENOTFOUND sonar.example");
  assert.equal(describeError(Object.assign(new Error(""), { code: "ECONNRESET" })), "ECONNRESET");
  const many = Array.from({ length: 9 }, (_, index) => connectError("ECONNREFUSED", `192.0.2.${index}`));
  const text = describeError(everyAddressFailed(...many));
  assert.match(text, /192\.0\.2\.3:443; 5 more$/);
  assert.doesNotMatch(text, /192\.0\.2\.4/);
  const huge = describeError(new Error("x".repeat(5_000)));
  assert.ok(Buffer.byteLength(huge) <= 512, `${Buffer.byteLength(huge)} bytes`);
});

test("a failed connection is no answer that names its cause, masked", async (t) => {
  const { client } = await setUp(t, neverAnswer);
  t.mock.method(globalThis, "fetch", () =>
    Promise.reject(everyAddressFailed(connectError("ECONNRESET", `token-${TEST_TOKEN}`), connectError("ENOTFOUND", "192.0.2.9"))),
  );
  const error = await client.request({ path: "/x" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assert.match(error.message, /GET \/x failed: fetch failed: ETIMEDOUT: ECONNRESET connect ECONNRESET token-\[masked\]:443; ENOTFOUND/);
  assertNoToken(error.message);
});

test("a refused connection names ECONNREFUSED", async (t) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { client } = await setUp(t, neverAnswer, { origin: `http://127.0.0.1:${port}` });
  const error = await client.request({ path: "/x" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assert.match(error.message, /failed: fetch failed: ECONNREFUSED connect ECONNREFUSED 127\.0\.0\.1/);
});

test("a token that a service echoes is masked in every error", async (t) => {
  const { client } = await setUp(t, ({ headers }, response) => sendJson(response, 500, { echo: headers.authorization, again: TEST_TOKEN }));
  const error = await client.request({ path: "/x" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof NoAnswerError);
  assertNoToken(error.message);
  assertNoToken(String(error.stack));
  assertNoToken(String((error.cause as Error).message));
  assert.match(error.message, /\[masked\]/);
});
