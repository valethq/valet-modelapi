import type { InferenceRequest, ModelInfo } from "@valethq/sdk";
import {
  type CustomModel,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT,
  type EndpointConfig,
  type ModelConfig,
} from "./config";
import { apiHeaders, apiUrl, type Fetch, send } from "./http";

export interface ResolvedModel {
  info: ModelInfo;
  /** The model id sent to the API. */
  apiModel: string;
  body?: Record<string, unknown>;
}

export function toModelInfo(m: ModelConfig): ModelInfo {
  return {
    id: m.id,
    name: m.name ?? m.id,
    contextWindow: m.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: m.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
    input: m.input ?? ["text"],
    reasoning: m.reasoning ?? (m.efforts?.length ?? 0) > 0,
    ...(m.efforts?.length ? { efforts: m.efforts } : {}),
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.fast ? { fast: true } : {}),
    ...(m.fastByDefault ? { fastByDefault: true } : {}),
    ...(m.cost ? { cost: m.cost } : {}),
  };
}

function toResolved(m: ModelConfig): ResolvedModel {
  return { apiModel: m.id, info: toModelInfo(m), ...(m.body && { body: m.body }) };
}

/** Effort and fast mode from the request, falling back to the model's defaults. */
export function wireOptions(req: InferenceRequest, model: ResolvedModel): { effort?: string; fast: boolean } {
  const effort = req.effort ?? model.info.defaultEffort;
  const fast = model.info.fast === true && (req.fast ?? model.info.fastByDefault) === true;
  return { ...(effort !== undefined ? { effort } : {}), fast };
}

interface ListedModel {
  id: string;
  display_name?: string;
  name?: string;
  max_input_tokens?: number;
  max_tokens?: number;
  context_length?: number;
  context_window?: number;
  /** Price per million tokens. Some gateways report one per provider as well. */
  suggested_input_price_per_million?: number;
  suggested_output_price_per_million?: number;
  providers?: {
    input_price_per_million?: number;
    output_price_per_million?: number;
    cache_pricing?: { read_per_million?: number };
  }[];
  capabilities?: string[];
  modalities?: string[];
  supported_parameters?: string[];
  /** OpenRouter-style: USD per token, as strings. */
  pricing?: {
    prompt?: string | number;
    completion?: string | number;
    input_cache_read?: string | number;
    cache_read?: string | number;
  };
  architecture?: { input_modalities?: string[] };
  top_provider?: { max_completion_tokens?: number; context_length?: number };
  contract?: { max_output_tokens?: number };
}

/** A price already expressed in USD per million tokens. Numbers arrive as strings from some gateways. */
function perMillion(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** OpenRouter reports USD per token. Anything outside a plausible per-million range means the field was
 * not what it claimed to be, so it is dropped rather than turned into a cost off by a million. */
function fromPerToken(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (n === 0) return 0;
  const price = n * 1_000_000;
  return price >= 0.0001 && price <= 10_000 ? price : undefined;
}

function fromListing(ep: EndpointConfig, m: ListedModel): ModelConfig {
  const ctx = m.max_input_tokens ?? m.context_length ?? m.context_window;
  const provider = m.providers?.[0];
  // Three published shapes, most explicit first: a per-million field, a per-provider per-million field,
  // then OpenRouter's per-token pricing. A provider that reports none stays unpriced.
  const input =
    perMillion(m.suggested_input_price_per_million) ??
    perMillion(provider?.input_price_per_million) ??
    fromPerToken(m.pricing?.prompt);
  const output =
    perMillion(m.suggested_output_price_per_million) ??
    perMillion(provider?.output_price_per_million) ??
    fromPerToken(m.pricing?.completion);
  const cacheRead =
    perMillion(provider?.cache_pricing?.read_per_million) ??
    fromPerToken(m.pricing?.input_cache_read ?? m.pricing?.cache_read);
  const maxOutput = m.max_tokens ?? m.contract?.max_output_tokens ?? m.top_provider?.max_completion_tokens;
  // Modalities say what the model takes; an endpoint that reports none keeps the old assumption.
  const modalities = m.modalities ?? m.architecture?.input_modalities;
  const input_kinds =
    modalities === undefined
      ? ep.api === "anthropic"
        ? (["text", "image"] as const)
        : (["text"] as const)
      : modalities.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image");
  const reasons =
    m.capabilities?.includes("reasoning") === true ||
    m.supported_parameters?.includes("reasoning") === true ||
    m.supported_parameters?.includes("include_reasoning") === true;
  return {
    id: m.id,
    name: m.display_name ?? m.name ?? m.id,
    ...(ctx && { contextWindow: ctx }),
    ...(maxOutput && { maxOutputTokens: maxOutput }),
    ...(input_kinds.length > 0 && { input: [...input_kinds] }),
    ...(reasons && { reasoning: true }),
    ...(input !== undefined &&
      output !== undefined && {
        cost: { input, output, ...(cacheRead !== undefined && { cacheRead }) },
      }),
  };
}

const TTL_OK = 10 * 60_000;
const TTL_FAIL = 5 * 60_000;

/** Configured models, or the endpoint's GET /models listing cached for 10 minutes. */
export function modelCatalog(
  ep: EndpointConfig,
  doFetch: Fetch,
  apiKey: () => Promise<string | undefined>,
  warn: (msg: string, data: Record<string, unknown>) => void,
  custom: () => CustomModel[] = () => [],
) {
  let cache: { at: number; ttl: number; models: ResolvedModel[] } | undefined;

  async function discover(): Promise<ResolvedModel[]> {
    const url = apiUrl(ep, ep.api === "anthropic" ? "/models?limit=1000" : "/models");
    const headers = apiHeaders(ep, await apiKey());
    const res = await send(doFetch, url, { headers, signal: AbortSignal.timeout(15_000) }, 0);
    const body = (await res.json()) as { data?: ListedModel[] };
    return (body.data ?? [])
      .filter((m) => typeof m.id === "string")
      .map((m) => toResolved(fromListing(ep, m)));
  }

  /** Custom models are appended; one that shares an id with a listed model is skipped. */
  async function all(): Promise<ResolvedModel[]> {
    const listed = await listedModels();
    const seen = new Set(listed.map((m) => m.info.id));
    return [
      ...listed,
      ...custom()
        .filter((m) => !seen.has(m.id))
        .map(toResolved),
    ];
  }

  async function listedModels(): Promise<ResolvedModel[]> {
    // v3: unset means "discover"; an empty list is deliberate — the endpoint offers no listed models.
    // A configured list decides which models exist, but the listing is still fetched to fill in what the
    // config leaves out: price, context and limits. Otherwise pinning a model costs you its cost estimate.
    if (ep.models !== undefined) {
      const found = await discovered();
      const byId = new Map(found.map((m) => [m.info.id, m.info]));
      return ep.models.map((m) => {
        const hit = byId.get(m.id);
        if (hit === undefined) return toResolved(m);
        return toResolved({
          ...m,
          ...(m.cost === undefined && hit.cost !== undefined && { cost: hit.cost }),
          ...(m.contextWindow === undefined && { contextWindow: hit.contextWindow }),
          ...(m.maxOutputTokens === undefined && { maxOutputTokens: hit.maxOutputTokens }),
          ...(m.reasoning === undefined && { reasoning: hit.reasoning }),
        });
      });
    }
    const listed = await discovered();
    return listed;
  }

  /** The endpoint's own listing, cached and tolerant of failure. */
  async function discovered(): Promise<ResolvedModel[]> {
    if (cache && Date.now() - cache.at < cache.ttl) return cache.models;
    try {
      cache = { at: Date.now(), ttl: TTL_OK, models: await discover() };
    } catch (error) {
      warn("model discovery failed", { endpoint: ep.id, error: String(error) });
      cache = { at: Date.now(), ttl: TTL_FAIL, models: cache?.models ?? [] };
    }
    return cache.models;
  }

  /** Picker id -> API model. Unknown ids pass through, so a model missing from the listing still runs. */
  async function resolve(id: string): Promise<ResolvedModel> {
    const hit = (await all()).find((m) => m.info.id === id);
    return hit ?? { apiModel: id, info: toModelInfo({ id }) };
  }

  return { list: async () => (await all()).map((m) => m.info), resolve };
}
