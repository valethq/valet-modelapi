import { expect, test } from "bun:test";
import type { EndpointConfig } from "../src/config";
import { createProvider } from "../src/provider";

const ep: EndpointConfig = {
  id: "e1",
  api: "openai",
  baseUrl: "http://unused",
  models: [{ id: "a", name: "A" }],
  customModels: [
    { id: "a", name: "Dup" },
    { id: "mine", name: "Mine" },
  ],
};

/** A listing that answers /models with one priced model, so no test touches the network. */
const listing = (models: unknown[]) => (_url: string, _init?: RequestInit) =>
  Promise.resolve(
    new Response(JSON.stringify({ object: "list", data: models }), {
      headers: { "content-type": "application/json" },
    }),
  );

test("listModels appends custom models after the configured ones and skips duplicate ids", async () => {
  const noop = () => {};
  const p = createProvider(ep, {
    fetch: listing([]),
    apiKey: async () => undefined,
    readBlob: async () => "",
    log: { debug: noop, info: noop, warn: noop, error: noop },
  });
  expect((await p.listModels()).map((m) => [m.id, m.name])).toEqual([
    ["a", "A"],
    ["mine", "Mine"],
  ]);
});

test("a configured model takes its price from the endpoint's listing", async () => {
  const noop = () => {};
  const p = createProvider(ep, {
    fetch: listing([
      {
        id: "a",
        display_name: "A from listing",
        context_length: 64000,
        suggested_input_price_per_million: 0.25,
        suggested_output_price_per_million: 1.1,
        providers: [{ cache_pricing: { read_per_million: 0.006 } }],
      },
    ]),
    apiKey: async () => undefined,
    readBlob: async () => "",
    log: { debug: noop, info: noop, warn: noop, error: noop },
  });
  const models = await p.listModels();
  const a = models.find((m) => m.id === "a");
  // The configured name still wins; the price and limits it left out come from the listing.
  expect(a?.name).toBe("A");
  expect(a?.cost).toEqual({ input: 0.25, output: 1.1, cacheRead: 0.006 });
  expect(a?.contextWindow).toBe(64000);
});

test("a listing without prices leaves the model unpriced rather than inventing one", async () => {
  const noop = () => {};
  const p = createProvider(ep, {
    fetch: listing([{ id: "a", display_name: "A" }]),
    apiKey: async () => undefined,
    readBlob: async () => "",
    log: { debug: noop, info: noop, warn: noop, error: noop },
  });
  const a = (await p.listModels()).find((m) => m.id === "a");
  expect(a?.cost).toBeUndefined();
});
