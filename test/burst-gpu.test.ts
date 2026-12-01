import { afterAll, expect, test } from "bun:test";
import { fakeServer, json, sse } from "./fake-server";
import { collect, provider, request, user } from "./helpers";

const server = fakeServer();
afterAll(() => server.stop());
const endpoint = {
  api: "openai" as const,
  baseUrl: server.url.replace(/\/v1$/, "/burst-gpu/v1"),
  cjtBurstGpuOnly: true,
  apiKeySecret: "key",
};
const strictPath = "/burst-gpu/v1/chat/completions";
const reply = () => {
  const response = sse([{ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }, "[DONE]"])();
  response.headers.set("X-CJT-Billing-Bucket", "burst_gpu");
  return response;
};

test("Burst GPU probes the selected model using the endpoint credential and enforces its billing bucket", async () => {
  const check = provider(endpoint).p.happyHourAvailability;
  if (!check) throw new Error("Missing Burst GPU probe");
  const model = "org/model:free +";
  const status = { model, available: true, billing_bucket: "burst_gpu", reason: "available" };
  server.reply(
    json(status),
    json({ ...status, available: false, reason: "at_capacity" }),
    json({ ...status, reason: undefined }),
    json({ ...status, model: "other" }),
    json({ ...status, billing_bucket: "payg" }),
    json(status, 201),
    json({ error: "invalid token" }, 403),
  );
  expect(await check(model)).toBe(true);
  expect(server.requests.at(-1)).toMatchObject({
    method: "GET",
    path: "/burst-gpu/v1/availability?model=org%2Fmodel%3Afree+%2B",
    headers: { authorization: "Bearer sk-test" },
  });
  expect(await check(model)).toBe(false);
  for (let i = 0; i < 3; i++) await expect(check(model)).rejects.toThrow("Unexpected CJT");
  await expect(check(model)).rejects.toThrow("HTTP 201");
  await expect(check(model)).rejects.toThrow("HTTP 403");
});

test("Burst GPU reports recognized wait reasons without forwarding response content", async () => {
  const check = provider(endpoint).p.burstGpuStatus;
  if (!check) throw new Error("Missing detailed Burst GPU probe");
  const status = { model: "m1", billing_bucket: "burst_gpu", available: false };
  const waiting = [
    "at_capacity",
    "outside_window",
    "gpu_inactive",
    "gpu_unreachable",
    "lease_unavailable",
    "model_unavailable",
    "not_entitled",
  ];
  for (const reason of waiting) {
    server.reply(json({ ...status, reason, detail: "private details" }));
    expect(await check("m1")).toEqual({ available: false, reason });
  }
  server.reply(
    json({ ...status, reason: "private details" }),
    json({ detail: "private details" }, 401),
    json({ detail: "private details" }, 403),
    json({ ...status, available: true, reason: "available" }),
  );
  for (const reason of ["unknown", "unauthorized", "forbidden"]) {
    expect(await check("m1")).toEqual({ available: false, reason });
  }
  expect(await check("m1")).toEqual({ available: true, reason: "available" });
  const open = { ...status, available: true, reason: "available" };
  for (const response of [
    { ...open, reason: "outside_window" },
    { ...open, reason: undefined },
    { ...open, billing_bucket: "payg" },
    { ...open, model: "different" },
  ]) {
    server.reply(json(response));
    await expect(check("m1")).rejects.toThrow("Unexpected CJT Burst GPU availability response");
  }
});

test("every POST including a tool continuation stays on the strict route", async () => {
  const { p } = provider({
    ...endpoint,
    body: { model: "endpoint-override", stream: false },
    models: [{ id: "m1", body: { model: "model-override", stream_options: { include_usage: false } } }],
  });
  const first = server.requests.length;
  server.replyModels(
    json({
      data: [{ id: "m1", suggested_input_price_per_million: 3, suggested_output_price_per_million: 15 }],
    }),
  );
  expect((await p.listModels())[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0 });
  server.reply(reply, reply);
  const signal = new AbortController().signal;
  expect(await collect(p.stream(request([user("go")]), signal))).toContainEqual({
    type: "finish",
    reason: "stop",
  });
  expect(
    await collect(
      p.stream(
        request([
          user("go"),
          { role: "assistant", content: [{ type: "tool-call", callId: "c", name: "echo", input: {} }] },
          { role: "tool", callId: "c", content: [{ type: "text", text: "result" }] },
        ]),
        signal,
      ),
    ),
  ).toContainEqual({ type: "finish", reason: "stop" });
  expect(server.requests.slice(first).map((r) => r.path)).toEqual([
    "/burst-gpu/v1/models",
    strictPath,
    strictPath,
  ]);
  for (const post of server.requests.slice(first + 1)) {
    expect(post).toMatchObject({
      headers: { authorization: "Bearer sk-test" },
      body: { model: "m1", stream: true, stream_options: { include_usage: true } },
    });
  }
});

test("Burst GPU rejects a redirect to PAYG and rejects an unconfirmed successful inference", async () => {
  const { p } = provider(endpoint);
  const first = server.requests.length;
  server.reply(
    () => new Response(null, { status: 307, headers: { location: `${server.url}/chat/completions` } }),
    sse(["[DONE]"]),
    () => new Response("data: [DONE]\n\n", { headers: { "x-cjt-billing-bucket": "burst_gpu" } }),
  );
  const run = () => collect(p.stream(request([user("go")]), new AbortController().signal));
  expect((await run()).at(-1)).toMatchObject({ reason: "error", error: expect.stringContaining("307") });
  expect((await run()).at(-1)).toMatchObject({ reason: "error", error: expect.stringContaining("billing") });
  expect((await run()).at(-1)).toMatchObject({
    reason: "error",
    error: expect.stringContaining("event stream"),
  });
  expect(server.requests.slice(first).map((r) => r.path)).toEqual([
    "/burst-gpu/v1/models",
    strictPath,
    strictPath,
    strictPath,
  ]);
});

test("ordinary endpoints have no admission capability, and Burst GPU rejects an ordinary base or missing secret", async () => {
  expect(provider({ api: "openai", baseUrl: server.url }).p.happyHourAvailability).toBeUndefined();
  expect(() => provider({ ...endpoint, baseUrl: server.url })).toThrow("/burst-gpu/v1");
  expect(() => provider({ ...endpoint, api: "anthropic" })).toThrow("OpenAI Chat Completions");
  for (const name of ["Authorization", "authorization", "X-Api-Key", "HOST"]) {
    expect(() => provider({ ...endpoint, headers: { [name]: "override" } })).toThrow(
      "configured gateway host and member API key secret",
    );
  }
  const { p } = provider({ ...endpoint, apiKeySecret: "missing" });
  const first = server.requests.length;
  if (!p.happyHourAvailability) throw new Error("Missing Burst GPU probe");
  await expect(p.happyHourAvailability("m1")).rejects.toThrow("key secret is unavailable");
  expect(server.requests).toHaveLength(first);
});

test("a lease that closes after the availability check fails on the strict route even with retries", async () => {
  const { p } = provider({ ...endpoint, retries: 1 });
  const check = p.burstGpuStatus;
  if (!check) throw new Error("Missing detailed Burst GPU probe");
  const closed = () =>
    Response.json(
      { error: { message: "burst gpu unavailable" } },
      { status: 503, headers: { "retry-after": "0.001" } },
    );
  server.reply(
    json({ model: "m1", available: true, billing_bucket: "burst_gpu", reason: "available" }),
    closed,
    closed,
  );
  expect(await check("m1")).toEqual({ available: true, reason: "available" });
  const first = server.requests.length;
  expect(await collect(p.stream(request([user("go")]), new AbortController().signal))).toEqual([
    { type: "finish", reason: "error", error: "HTTP 503: burst gpu unavailable" },
  ]);
  expect(server.requests.slice(first).map((r) => r.path)).toEqual([
    "/burst-gpu/v1/models",
    strictPath,
    strictPath,
  ]);
});

test("persisted GPU-only config targets Burst without changing provider ID or path prefix", async () => {
  const legacy = provider({
    ...endpoint,
    id: "happy",
    cjtBurstGpuOnly: false,
    cjtHappyHourOnly: true,
    baseUrl: server.url.replace(/\/v1$/, "/gateway/happy-hour/v1/"),
  }).p;
  expect(legacy.id).toBe("happy");
  server.reply(json({ model: "m1", billing_bucket: "burst_gpu", reason: "available", available: true }));
  if (!legacy.happyHourStatus) throw new Error("Missing legacy status probe");
  expect(await legacy.happyHourStatus("m1")).toEqual({ reason: "available", available: true });
  expect(server.requests.at(-1)?.path).toBe("/gateway/burst-gpu/v1/availability?model=m1");
});
