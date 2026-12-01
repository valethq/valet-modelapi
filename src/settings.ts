import type { Display, PluginContext } from "@valethq/sdk";
import type { ModelApiConfig } from "./config";
import type { EndpointProvider } from "./provider";

export function registerSettings(
  ctx: PluginContext<ModelApiConfig>,
  providers: () => EndpointProvider[],
): void {
  const status = new WeakMap<EndpointProvider, Awaited<ReturnType<EndpointProvider["checkConnection"]>>>();
  const find = (id: unknown) => providers().find((provider) => provider.id === id);
  ctx.scopes.define({ name: "settings", version: 2, cardinality: "many" });
  ctx.scopes.provide("settings", {
    options: {
      async models({ endpoint }) {
        const models = await find(endpoint)?.listModels();
        return (models ?? []).map(({ id, name }) => ({ value: id, label: name }));
      },
      async efforts({ endpoint, model }) {
        const models = await find(endpoint)?.listModels();
        const selected = models?.find(({ id }) => id === model);
        return (selected?.efforts ?? []).map((value) => ({ value }));
      },
    },
    actions: {
      async reloadModels({ endpoint }) {
        const provider = find(endpoint);
        if (!provider) throw new Error("Save the endpoint before checking its connection.");
        status.set(provider, await provider.checkConnection());
      },
    },
    subsections() {
      const items: Display[] = providers().flatMap((provider) => [
        { type: "heading", text: provider.label },
        { type: "badge", ...(status.get(provider) ?? { text: "Connection unchecked", tone: "normal" }) },
        {
          type: "action",
          text: "Check connection and reload models",
          action: "reloadModels",
          args: { endpoint: provider.id },
        },
      ]);
      if (items.length === 0) items.push({ type: "note", text: "Save an endpoint to check its connection." });
      return [{ id: "account", label: "Account", order: -2, items }];
    },
  });
}
