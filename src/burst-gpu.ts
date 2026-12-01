import type { EndpointConfig } from "./config";
import { apiHeaders, apiUrl, type Fetch } from "./http";

export const burstGpuBucket = "burst_gpu";

export function burstGpuEndpoint(ep: EndpointConfig): EndpointConfig {
  if (!ep.cjtBurstGpuOnly && !ep.cjtHappyHourOnly) return ep;
  let url: URL;
  try {
    url = new URL(ep.baseUrl);
  } catch {
    throw new Error("CJT Burst GPU requires a valid gateway URL");
  }
  // Normalize only the dedicated legacy suffix. The provider ID stays fixed for queued Runners.
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/happy-hour\/v1$/, "/burst-gpu/v1");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/burst-gpu/v1")
  ) {
    throw new Error("CJT Burst GPU requires the gateway base URL ending in /burst-gpu/v1");
  }
  if (ep.api !== "openai" || (ep.auth && ep.auth !== "bearer") || !ep.apiKeySecret?.trim()) {
    throw new Error("CJT Burst GPU requires OpenAI Chat Completions and a bearer API key secret");
  }
  const headers = new Headers(ep.headers);
  if (headers.has("authorization") || headers.has("x-api-key") || headers.has("host")) {
    throw new Error("CJT Burst GPU requires the configured gateway host and member API key secret");
  }
  return { ...ep, cjtBurstGpuOnly: true, baseUrl: url.href };
}

// spec-gap: inference@1 has no server-side admission probe. Only the restricted provider exposes it.
const waitReasons = new Set([
  "at_capacity",
  "gpu_inactive",
  "gpu_unreachable",
  "lease_unavailable",
  "model_unavailable",
  "not_entitled",
  "outside_window",
]);

interface BurstGpuStatus {
  available: boolean;
  reason: string;
}

export interface BurstGpuCapability {
  burstGpuStatus(model: string, signal?: AbortSignal): Promise<BurstGpuStatus>;
  happyHourAvailability(model: string, signal?: AbortSignal): Promise<boolean>;
  happyHourStatus(model: string, signal?: AbortSignal): Promise<BurstGpuStatus>;
}

export function burstGpuCapability(
  ep: EndpointConfig,
  doFetch: Fetch,
  apiKey: () => Promise<string | undefined>,
): BurstGpuCapability {
  async function probe(
    model: string,
    signal: AbortSignal | undefined,
    reportAuthFailure: boolean,
  ): Promise<BurstGpuStatus> {
    const url = new URL(apiUrl(ep, "/availability"));
    url.searchParams.set("model", model);
    const timeout = AbortSignal.timeout(10_000);
    const response = await doFetch(url.href, {
      headers: apiHeaders(ep, await apiKey()),
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (reportAuthFailure && (response.status === 401 || response.status === 403)) {
        return { available: false, reason: response.status === 401 ? "unauthorized" : "forbidden" };
      }
      throw new Error(`CJT Burst GPU availability returned HTTP ${response.status}`);
    }
    const status = (await response.json().catch(() => null)) as {
      model?: unknown;
      billing_bucket?: unknown;
      available?: unknown;
      reason?: unknown;
    } | null;
    if (
      status?.model !== model ||
      status.billing_bucket !== burstGpuBucket ||
      typeof status.available !== "boolean" ||
      (status.available && status.reason !== "available")
    ) {
      throw new Error("Unexpected CJT Burst GPU availability response");
    }
    if (status.available) return { available: true, reason: "available" };
    const reason =
      typeof status.reason === "string" && waitReasons.has(status.reason) ? status.reason : "unknown";
    return { available: false, reason };
  }

  const status = (model: string, signal?: AbortSignal) => probe(model, signal, true);
  return {
    burstGpuStatus: status,
    happyHourStatus: status,
    happyHourAvailability: async (model, signal) => (await probe(model, signal, false)).available,
  };
}
