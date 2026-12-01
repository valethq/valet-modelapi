import { expect, test } from "bun:test";
import { modelCatalog } from "../src/models";

/** Runs the catalog against a canned listing, so each provider shape is exercised without a network. */
const catalogFor = (data: unknown[]) => {
  const noop = () => {};
  return modelCatalog(
    { id: "e1", api: "openai", baseUrl: "http://unused", models: undefined },
    () =>
      Promise.resolve(
        new Response(JSON.stringify({ object: "list", data }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    async () => undefined,
    noop,
  );
};

const one = async (data: unknown[]) => (await catalogFor(data).list())[0];

test("a per-million listing is used as it stands", async () => {
  const m = await one([
    { id: "a", suggested_input_price_per_million: 0.25, suggested_output_price_per_million: 1.1 },
  ]);
  expect(m?.cost).toEqual({ input: 0.25, output: 1.1 });
});

test("a per-provider per-million listing is used when the top level has none", async () => {
  const m = await one([
    {
      id: "a",
      providers: [
        {
          input_price_per_million: 3,
          output_price_per_million: 15,
          cache_pricing: { read_per_million: 0.3 },
        },
      ],
    },
  ]);
  expect(m?.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3 });
});

test("OpenRouter's per-token strings become per-million prices", async () => {
  const m = await one([
    {
      id: "a",
      pricing: { prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000003" },
      top_provider: { max_completion_tokens: 393216 },
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["include_reasoning"],
    },
  ]);
  expect(m?.cost).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 });
  expect(m?.maxOutputTokens).toBe(393216);
  expect(m?.input).toEqual(["text", "image"]);
  expect(m?.reasoning).toBe(true);
});

test("a free model stays free rather than becoming unpriced", async () => {
  const m = await one([{ id: "a", pricing: { prompt: "0", completion: "0" } }]);
  expect(m?.cost).toEqual({ input: 0, output: 0 });
});

test("a price that is not plausible per-million is dropped, not multiplied", async () => {
  // 0.15 read as per-token would be $150,000 per million.
  const m = await one([{ id: "a", pricing: { prompt: "0.15", completion: "1.1" } }]);
  expect(m?.cost).toBeUndefined();
});

test("a listing with no prices leaves the model unpriced", async () => {
  const m = await one([{ id: "a", display_name: "A" }]);
  expect(m?.cost).toBeUndefined();
});
