import { expect, test } from "bun:test";
import type { PluginContext, SettingsContribution } from "@valethq/sdk";
import type { ModelApiConfig } from "../src/config";
import { createProvider } from "../src/provider";
import { registerSettings } from "../src/settings";

test("endpoint settings check connectivity and refresh discovery for the selected endpoint", async () => {
  const noop = () => {};
  let settings: SettingsContribution = {};
  let rows = [{ id: "old" }];
  let requestCount = 0;
  let failure = false;
  const endpoint = createProvider(
    { api: "openai", id: "local", baseUrl: "http://api.local/v1" },
    {
      async fetch(url) {
        expect(url).toBe("http://api.local/v1/models");
        requestCount++;
        return failure
          ? Response.json({ error: { message: "private provider detail" } }, { status: 401 })
          : Response.json({ data: rows });
      },
      apiKey: async () => undefined,
      readBlob: async () => "",
      log: { debug: noop, info: noop, warn: noop, error: noop },
    },
  );
  registerSettings(
    {
      scopes: {
        define: noop,
        provide(_scope: string, contribution: SettingsContribution) {
          settings = contribution;
        },
      },
    } as unknown as PluginContext<ModelApiConfig>,
    () => [endpoint],
  );

  const args = { endpoint: "local" };
  expect(await settings.options?.models?.(args)).toEqual([{ value: "old", label: "old" }]);
  expect((await settings.subsections?.())?.[0]?.items[1]).toMatchObject({ text: "Connection unchecked" });
  rows = [{ id: "new" }];
  await settings.actions?.reloadModels?.(args);
  expect((await settings.subsections?.())?.[0]?.items[1]).toMatchObject({ tone: "good" });
  expect(await settings.options?.models?.(args)).toEqual([{ value: "new", label: "new" }]);
  failure = true;
  await settings.actions?.reloadModels?.(args);
  expect((await settings.subsections?.())?.[0]?.items[1]).toMatchObject({
    text: "Model list returned HTTP 401.",
    tone: "warning",
  });
  expect(await settings.options?.models?.(args)).toEqual([{ value: "new", label: "new" }]);
  expect(requestCount).toBe(3);
});
