import { definePlugin, type PluginContext } from "@valethq/sdk";
import type { EndpointConfig, ModelApiConfig } from "./config";
import { createProvider } from "./provider";
import { registerSettings } from "./settings";

function checkEndpoints(endpoints: EndpointConfig[]): void {
  const seen = new Set<string>();
  for (const ep of endpoints) {
    if (!ep.id.trim()) throw new Error("endpoint id must not be empty");
    if (seen.has(ep.id)) throw new Error(`duplicate endpoint id "${ep.id}"`);
    seen.add(ep.id);
  }
}

function provideAll(ctx: PluginContext<ModelApiConfig>, config: ModelApiConfig | undefined) {
  const endpoints = config?.endpoints ?? [];
  checkEndpoints(endpoints);
  const deps = {
    fetch: (url: string, init: RequestInit) => fetch(url, init),
    apiKey: async (name: string) => (await ctx.secrets.get(name))?.trim(),
    readBlob: async (id: string) =>
      Buffer.from(await Bun.file(ctx.store.blobs.path(id)).arrayBuffer()).toString("base64"),
    log: ctx.log,
  };
  return endpoints.map((ep) => {
    const provider = createProvider(ep, deps);
    return { provider, registration: ctx.scopes.provide("inference", provider, { key: ep.id }) };
  });
}

export default definePlugin<ModelApiConfig>({
  activate(ctx) {
    let provided = provideAll(ctx, ctx.config);
    registerSettings(ctx, () => provided.map(({ provider }) => provider));
    ctx.onConfigChange((next) => {
      checkEndpoints(next?.endpoints ?? []);
      for (const { registration } of provided) registration.dispose();
      provided = provideAll(ctx, next);
    });
  },
});
