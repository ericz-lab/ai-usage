import type { GptCatalog } from "./space-pricing.ts";
/**
 * API-equivalent cost estimates, in dollars per million tokens. GPT prices come from ai-space.
 * Anthropic and DeepSeek prices too, per model id, when ai-space serves them (its price module);
 * a Claude model it does not list yet takes the price of the newest listed model of its family;
 * without a listed family, the family name the id contains picks a price below
 * (claude.com/pricing#api, June 2026); DeepSeek's by id at peak. These tables are only the
 * fallback for an older Space. Gemini models use the Gemini API Standard prices by id. Anything else
 * (local models, `<synthetic>`, unknown ids) has no price and shows as "n/a" rather than as zero.
 * Subscription plans are flat-rate, so for them the figure is what the same usage would have cost
 * on the API, not a bill.
 */

export type Price = { input: number; output: number; cacheWrite: number | null; cacheRead: number;
  longContext?: { threshold: number; inputMultiplier: number; outputMultiplier: number } | null };
export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; serviceTier?: string | null };

/** First match wins; more specific names first. */
export const PRICES: { family: string; price: Price }[] = [
  { family: "fable", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  { family: "mythos", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  { family: "opus", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { family: "sonnet", price: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } },
  { family: "haiku", price: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } },
];

/**
 * DeepSeek list prices, USD per million tokens at peak: input (cache miss),
 * cache write (the API charges no extra for writing, so it equals input),
 * cache hit, output. Off-peak calls cost half, but a session log has no
 * per-request billing window, so this table is the peak estimate (the same
 * convention as ai-space's own DeepSeek runtime).
 */
export const DEEPSEEK_PRICES: Record<string, Price> = {
  "deepseek-flash": { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.006 },
  "deepseek-v4-flash": { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.006 },
  "deepseek-v4-pro": { input: 1.32, output: 3.96, cacheWrite: 1.32, cacheRead: 0.044 },
};

/**
 * Gemini API paid-tier Standard prices (aistudio.google.com/docs/pricing, read
 * 2026-12-25), USD per million tokens; output includes thinking tokens. Caching
 * has a read price and no write price of its own, so a cache write costs input.
 * Only models with one price for every date and prompt length are listed: the
 * table has no effective dates.
 */
export const GEMINI_PRICES: Record<string, Price> = {
  "gemini-4-carbon": { input: 4, output: 20, cacheWrite: 4, cacheRead: 0.2 },
  "gemini-4-neon": { input: 3, output: 15, cacheWrite: 3, cacheRead: 0.15 },
  // Google lists Helium as `gemini-helium`; Antigravity's log calls it `gemini-4-helium`.
  "gemini-4-helium": { input: 1.5, output: 7.5, cacheWrite: 1.5, cacheRead: 0.075 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheWrite: 1.5, cacheRead: 0.075 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheWrite: 1.5, cacheRead: 0.075 },
};

/** GPT dates come from the cached ai-space catalogue. */
export const PRICING_AS_OF = "Anthropic 2026-06 · DeepSeek peak list · Gemini 2026-12";
/** What the status line says about the prices in use. */
export function pricingAsOf(catalog?: GptCatalog): string {
  const claude = catalog?.anthropic ? `Anthropic from ai-space ${catalog.anthropic.fetchedAt.slice(0, 10)}, else 2026-06` : "Anthropic 2026-06";
  const deepseek = catalog?.deepseek ? `DeepSeek from ai-space ${catalog.deepseek.fetchedAt.slice(0, 10)}` : "DeepSeek peak list";
  return `${claude} · ${deepseek} · Gemini 2026-12 / OpenAI ${catalog?.asOf ?? "unavailable"}`;
}
const openaiModel = (model: string) => model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, "");

/** ai-space's Anthropic price for this id, or for the id without its `-20251001` snapshot date. */
function claudeListed(m: string, catalog?: GptCatalog): Price | undefined {
  const listed = catalog?.anthropic?.models;
  return listed ? listed[m] ?? listed[m.replace(/-\d{8}$/, "")] : undefined;
}

/**
 * The newest listed model of the same family, for a Claude id the catalogue does not list yet: a
 * release is in use days before its price is published, and the family table's is older than both.
 */
function newestOfFamily(m: string, catalog?: GptCatalog): Price | undefined {
  const family = m.match(/^claude-([a-z]+)-\d/)?.[1];
  let best: { version: number; price: Price } | undefined;
  for (const [id, price] of Object.entries(catalog?.anthropic?.models ?? {})) {
    const v = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/);
    if (!v || v[1] !== family) continue;
    const version = Number(v[2]) * 100 + Number(v[3] ?? 0);
    if (!best || version > best.version) best = { version, price };
  }
  return best?.price;
}

export function priceFor(model: string, catalog?: GptCatalog): Price | null {
  const m = model.toLowerCase();
  if (m.startsWith("gpt-")) return catalog?.models[openaiModel(m)] ?? null;
  if (m.startsWith("deepseek-")) return catalog?.deepseek?.models[m] ?? DEEPSEEK_PRICES[m] ?? null;
  const listed = m.startsWith("claude-") ? claudeListed(m, catalog) ?? newestOfFamily(m, catalog) : undefined;
  if (listed) return listed;
  if (m.startsWith("gemini-")) return GEMINI_PRICES[m] ?? null;
  for (const { family, price } of PRICES) if (m.includes(family)) return price;
  return null;
}

/** Dollars, or null when the model has no price. */
export function costOf(model: string, u: TokenUsage, catalog?: GptCatalog): number | null {
  const p = priceFor(model, catalog);
  if (!p) return null;
  const id = openaiModel(model);
  if (id.startsWith("gpt-")) {
    const rate = catalog?.models[id];
    if (!rate || u.cacheWrite > 0 && rate.cacheWrite === null) return null;
    const long = rate.longContext && u.input + u.cacheRead + u.cacheWrite > rate.longContext.threshold ? rate.longContext : null;
    const fast = u.serviceTier === "priority" || u.serviceTier === "fast";
    if (fast && rate.fastMultiplier === null) return null;
    if (u.serviceTier && !["default", "standard", "priority", "fast"].includes(u.serviceTier)) return null;
    return ((u.input * rate.input + u.cacheWrite * (rate.cacheWrite ?? 0) + u.cacheRead * rate.cacheRead) * (long?.inputMultiplier ?? 1)
      + u.output * rate.output * (long?.outputMultiplier ?? 1)) * (fast ? rate.fastMultiplier! : 1) / catalog!.unitTokens;
  }
  if (u.cacheWrite > 0 && p.cacheWrite === null) return null;
  const long = p.longContext && u.input + u.cacheRead + u.cacheWrite > p.longContext.threshold ? p.longContext : null;
  return ((u.input * p.input + u.cacheWrite * (p.cacheWrite ?? 0) + u.cacheRead * p.cacheRead) * (long?.inputMultiplier ?? 1)
    + u.output * p.output * (long?.outputMultiplier ?? 1)) / 1e6;
}

/** `claude-haiku-4-5-20251001` -> `haiku 4.5`, `claude-fable-5-1` -> `fable 5.1`; DeepSeek ids get their catalogue name, `gemini-4-neon` -> `Gemini 4 Neon`; unknown shapes are returned as is. */
export function shortModel(model: string): string {
  if (model === "deepseek-v4-pro") return "DeepSeek V4 Pro";
  if (model === "deepseek-flash" || model === "deepseek-v4-flash") return "DeepSeek Flash";
  if (model.startsWith("gemini-")) return geminiName(model);
  const m = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/);
  if (!m) return model;
  return `${m[1]} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

const geminiName = (model: string) => model.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

/** Higher = more capable; used to name a session's primary model. */
export function modelRank(model: string): number {
  const m = model.toLowerCase();
  if (m === "gpt-6-astra") return 5;
  if (m.includes("-sol")) return 3;
  if (m.includes("-terra")) return 2;
  if (m.includes("-luna")) return 1;
  if (m.includes("fable") || m.includes("mythos")) return 5;
  if (m.includes("opus")) return 3;
  if (m.includes("sonnet")) return 2;
  if (m.includes("haiku")) return 1;
  if (m === "gemini-4-neon") return 3;
  if (m === "gemini-4-hydrogen") return 2;
  if (m === "deepseek-v4-pro") return 3;
  if (m.startsWith("deepseek-")) return 1;
  return 0;
}
