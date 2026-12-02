import {
  createCopAmount,
  type AvailabilityStatus,
  type DiscoveredListing,
  type DiscoveryTarget,
} from "@priceradar/domain";
import type {
  CatalogProvider,
  DiscoveryOptions,
  DiscoveryResult,
  ProviderCapabilities,
} from "./contracts.ts";

export const RAPPI_PUBLIC_BASE_URL = "https://www.rappi.com.co";

export const DEFAULT_RAPPI_STORE_SLUGS: readonly string[] = [
  "900130995-turbo-super",
  "900054525-carulla-fresh",
];

const DEFAULT_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "es-CO,es;q=0.9",
};

const CHALLENGE_PATTERNS: readonly RegExp[] = [
  /cf-turnstile/i,
  /just a moment\.\.\./i,
  /attention required!\s*\|\s*cloudflare/i,
  /g-recaptcha/i,
  /hcaptcha/i,
];

export interface ParsedStorefrontInfo {
  readonly storeName?: string;
  readonly storeUrl?: string;
  readonly productPaths: readonly string[];
  readonly challengeDetected: boolean;
}

export interface ParsedPackaging {
  readonly packagingLabel: string;
  readonly unitQuantity: number;
  readonly unitType: "g" | "ml" | "unit" | "kg" | "l";
}

export interface RappiPublicSsrProviderOptions {
  readonly storeSlugs?: readonly string[];
  readonly extraProductUrls?: readonly string[];
  readonly maxProductsPerStore?: number;
  readonly requestDelayMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly logger?: (message: string) => void;
}

export function detectHtmlSecurityChallenge(html: string): boolean {
  return CHALLENGE_PATTERNS.some((pattern) => pattern.test(html));
}

export function extractJsonLdBlocks(html: string): readonly Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const regex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") {
            results.push(item as Record<string, unknown>);
          }
        }
      } else if (parsed && typeof parsed === "object") {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  return results;
}

export function parsePackagingFromTitle(name: string): ParsedPackaging {
  const kgMatch = /(\d+(?:[.,]\d+)?)\s*(?:kg|kilo|kilos)\b/i.exec(name);
  if (kgMatch?.[1]) {
    const qty = Number(kgMatch[1].replace(",", "."));
    if (Number.isFinite(qty) && qty > 0) {
      return { packagingLabel: `${kgMatch[1]} kg`, unitQuantity: qty, unitType: "kg" };
    }
  }

  const gMatch = /(\d+(?:[.,]\d+)?)\s*(?:g|gr|gramos)\b/i.exec(name);
  if (gMatch?.[1]) {
    const qty = Number(gMatch[1].replace(",", "."));
    if (Number.isFinite(qty) && qty > 0) {
      return { packagingLabel: `${gMatch[1]} g`, unitQuantity: qty, unitType: "g" };
    }
  }

  const mlMatch = /(\d+(?:[.,]\d+)?)\s*(?:ml|cc)\b/i.exec(name);
  if (mlMatch?.[1]) {
    const qty = Number(mlMatch[1].replace(",", "."));
    if (Number.isFinite(qty) && qty > 0) {
      return { packagingLabel: `${mlMatch[1]} ml`, unitQuantity: qty, unitType: "ml" };
    }
  }

  const lMatch = /(\d+(?:[.,]\d+)?)\s*(?:l|lt|lts|litro|litros)\b/i.exec(name);
  if (lMatch?.[1]) {
    const qty = Number(lMatch[1].replace(",", "."));
    if (Number.isFinite(qty) && qty > 0) {
      return { packagingLabel: `${lMatch[1]} l`, unitQuantity: qty, unitType: "l" };
    }
  }

  const unitMatch = /(?:x\s*)?(\d+)\s*(?:un|und|unds|unid|unidades|uds|paq)\b/i.exec(
    name,
  );
  if (unitMatch?.[1]) {
    const qty = Number(unitMatch[1]);
    if (Number.isFinite(qty) && qty > 0) {
      return {
        packagingLabel: `${unitMatch[1]} un`,
        unitQuantity: qty,
        unitType: "unit",
      };
    }
  }

  return { packagingLabel: "1 unidad", unitQuantity: 1, unitType: "unit" };
}

export function parseStorefrontHtml(html: string): ParsedStorefrontInfo {
  if (detectHtmlSecurityChallenge(html)) {
    return { productPaths: [], challengeDetected: true };
  }

  const ldBlocks = extractJsonLdBlocks(html);
  const storeLd = ldBlocks.find((block) => block["@type"] === "Store");
  const storeName =
    typeof storeLd?.["name"] === "string" ? storeLd["name"].trim() : undefined;
  const storeUrl =
    typeof storeLd?.["url"] === "string" ? storeLd["url"].trim() : undefined;

  const pathSet = new Set<string>();
  const linkRegex = /href=["'](\/p\/[a-z0-9-]+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null) {
    if (match[1]) {
      pathSet.add(match[1]);
    }
  }

  return {
    ...(storeName ? { storeName } : {}),
    ...(storeUrl ? { storeUrl } : {}),
    productPaths: [...pathSet],
    challengeDetected: false,
  };
}

function mapSchemaAvailability(raw: unknown): AvailabilityStatus {
  if (typeof raw !== "string") return "UNKNOWN";
  const lower = raw.toLowerCase();
  if (lower.includes("instock")) return "IN_STOCK";
  if (lower.includes("limitedavailability")) return "LOW_STOCK";
  if (lower.includes("outofstock") || lower.includes("soldout")) return "OUT_OF_STOCK";
  return "UNKNOWN";
}

function sanitizeCanonicalUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, RAPPI_PUBLIC_BASE_URL);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return `${RAPPI_PUBLIC_BASE_URL}/p/unknown`;
  }
}

export function parseProductPageHtml(params: {
  readonly html: string;
  readonly productUrl: string;
  readonly providerId: string;
  readonly storeId: string;
  readonly fallbackStoreName: string;
  readonly categorySlug: string;
  readonly observedAtIso: string;
}): {
  readonly listing: DiscoveredListing | null;
  readonly challengeDetected: boolean;
} {
  if (detectHtmlSecurityChallenge(params.html)) {
    return { listing: null, challengeDetected: true };
  }

  const ldBlocks = extractJsonLdBlocks(params.html);
  const productLd = ldBlocks.find((block) => block["@type"] === "Product");
  if (!productLd) {
    return { listing: null, challengeDetected: false };
  }

  const rawName = typeof productLd["name"] === "string" ? productLd["name"].trim() : "";
  const rawSku =
    typeof productLd["sku"] === "string" || typeof productLd["sku"] === "number"
      ? String(productLd["sku"]).trim()
      : "";

  const slugSkuMatch = /-(\d+)$/.exec(sanitizeCanonicalUrl(params.productUrl));
  const externalProductId = rawSku || slugSkuMatch?.[1] || "";

  if (!rawName || !externalProductId) {
    return { listing: null, challengeDetected: false };
  }

  const rawOffers = productLd["offers"];
  const offerObj: Record<string, unknown> | null = Array.isArray(rawOffers)
    ? ((rawOffers[0] as Record<string, unknown> | undefined) ?? null)
    : rawOffers && typeof rawOffers === "object"
      ? (rawOffers as Record<string, unknown>)
      : null;

  if (!offerObj) {
    return { listing: null, challengeDetected: false };
  }

  const currency =
    typeof offerObj["priceCurrency"] === "string"
      ? offerObj["priceCurrency"].toUpperCase()
      : "";
  if (currency && currency !== "COP") {
    return { listing: null, challengeDetected: false };
  }

  const rawPriceVal = offerObj["price"] ?? offerObj["lowPrice"];
  const numericPrice =
    typeof rawPriceVal === "number"
      ? rawPriceVal
      : typeof rawPriceVal === "string"
        ? Number(rawPriceVal.replace(/[^\d.]/g, ""))
        : NaN;

  if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
    return { listing: null, challengeDetected: false };
  }

  const observedPriceCop = createCopAmount(Math.round(numericPrice));

  let declaredReferencePriceCop: ReturnType<typeof createCopAmount> | undefined;
  const rawHighPrice = offerObj["highPrice"];
  if (rawHighPrice !== undefined) {
    const highNum =
      typeof rawHighPrice === "number"
        ? rawHighPrice
        : typeof rawHighPrice === "string"
          ? Number(rawHighPrice.replace(/[^\d.]/g, ""))
          : NaN;
    if (Number.isFinite(highNum) && Math.round(highNum) > observedPriceCop) {
      declaredReferencePriceCop = createCopAmount(Math.round(highNum));
    }
  }

  const brandObj = productLd["brand"];
  const brandName =
    typeof brandObj === "string"
      ? brandObj.trim()
      : brandObj &&
          typeof brandObj === "object" &&
          typeof (brandObj as Record<string, unknown>)["name"] === "string"
        ? String((brandObj as Record<string, unknown>)["name"]).trim()
        : "Sin marca";

  const sellerObj = offerObj["seller"];
  const sellerName =
    sellerObj &&
    typeof sellerObj === "object" &&
    typeof (sellerObj as Record<string, unknown>)["name"] === "string"
      ? String((sellerObj as Record<string, unknown>)["name"]).trim()
      : undefined;

  const rawImage = productLd["image"];
  const imageUrl =
    typeof rawImage === "string"
      ? rawImage
      : Array.isArray(rawImage) && typeof rawImage[0] === "string"
        ? rawImage[0]
        : undefined;

  const canonicalUrl = sanitizeCanonicalUrl(
    typeof productLd["url"] === "string" ? productLd["url"] : params.productUrl,
  );
  const packaging = parsePackagingFromTitle(rawName);
  const availability = mapSchemaAvailability(offerObj["availability"]);

  return {
    challengeDetected: false,
    listing: {
      providerId: params.providerId,
      store: {
        providerId: params.providerId,
        externalStoreId: params.storeId,
        name: sellerName || params.fallbackStoreName,
        categorySlug: params.categorySlug,
      },
      variant: {
        externalProductId,
        externalVariantId: `${externalProductId}-default`,
        name: rawName,
        brand: brandName || "Sin marca",
        categorySlug: params.categorySlug,
        categoryName: "Supermercados",
        packagingLabel: packaging.packagingLabel,
        unitQuantity: packaging.unitQuantity,
        unitType: packaging.unitType,
        ...(imageUrl ? { imageUrl } : {}),
        productUrl: canonicalUrl,
      },
      geographicContext: {
        countryCode: "CO",
        citySlug: "colombia-ssr",
        cityName: "Colombia (Catálogo Público SSR)",
      },
      observedPriceCop,
      ...(declaredReferencePriceCop !== undefined ? { declaredReferencePriceCop } : {}),
      availability,
      provenance: "PUBLIC_STOREFRONT_UNAUTHENTICATED",
      sourceObservedAt: params.observedAtIso,
    },
  };
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseStoreSlugsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env.PRICERADAR_RAPPI_STORE_SLUGS?.trim();
  if (!raw) return DEFAULT_RAPPI_STORE_SLUGS;
  const parsed = raw
    .split(",")
    .map((s) =>
      s
        .trim()
        .replace(/^\/+tiendas\//, "")
        .replace(/^\/+/, ""),
    )
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_RAPPI_STORE_SLUGS;
}

export function parseExtraProductUrlsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env.PRICERADAR_RAPPI_PRODUCT_URLS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) =>
      entry.startsWith("http")
        ? entry
        : `${RAPPI_PUBLIC_BASE_URL}${entry.startsWith("/") ? entry : `/${entry}`}`,
    );
}

export class RappiPublicSsrProvider implements CatalogProvider {
  public readonly id = "rappi-public-ssr";
  public readonly displayName = "Rappi Colombia (Catálogo Público SSR)";

  private readonly storeSlugs: readonly string[];
  private readonly extraProductUrls: readonly string[];
  private readonly maxProductsPerStore: number;
  private readonly requestDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly logger: (message: string) => void;

  public constructor(options: RappiPublicSsrProviderOptions = {}) {
    this.storeSlugs = options.storeSlugs ?? parseStoreSlugsFromEnv();
    this.extraProductUrls = options.extraProductUrls ?? parseExtraProductUrlsFromEnv();
    const envMax = Number(process.env.PRICERADAR_RAPPI_MAX_PRODUCTS_PER_STORE ?? "15");
    this.maxProductsPerStore = Math.min(
      60,
      Math.max(1, options.maxProductsPerStore ?? (Number.isFinite(envMax) ? envMax : 15)),
    );
    const envDelay = Number(process.env.PRICERADAR_RAPPI_REQUEST_DELAY_MS ?? "250");
    this.requestDelayMs = Math.max(
      0,
      options.requestDelayMs ?? (Number.isFinite(envDelay) ? envDelay : 250),
    );
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? (() => {});
  }

  public getCapabilities(): ProviderCapabilities {
    return {
      supportsCatalogExploration: true,
      supportsCategoryDiscovery: false,
      supportsPagination: false,
      supportsStoreSpecificListings: true,
      supportsStableProductIdentity: true,
      supportsProductVariants: false,
      supportsDeclaredReferencePrice: true,
      supportsAvailabilityStatus: true,
      supportsGeographicContext: false,
      supportsProductImages: true,
      supportsSourceTimestamps: true,
      isSimulatedFixture: false,
    };
  }

  public getDefaultTargets(): readonly DiscoveryTarget[] {
    const targets: DiscoveryTarget[] = this.storeSlugs.map((slug, index) => ({
      targetId: `rappi-ssr:${slug}`,
      providerId: this.id,
      storeId: slug,
      categorySlug: "supermercados",
      geographicContext: {
        countryCode: "CO",
        citySlug: "colombia-ssr",
        cityName: "Colombia (Catálogo Público SSR)",
      },
      enabled: true,
      priority: index + 1,
    }));

    if (this.extraProductUrls.length > 0) {
      targets.push({
        targetId: "rappi-ssr:watchlist",
        providerId: this.id,
        storeId: "rappi-watchlist",
        categorySlug: "supermercados",
        geographicContext: {
          countryCode: "CO",
          citySlug: "colombia-ssr",
          cityName: "Colombia (Catálogo Público SSR)",
        },
        enabled: true,
        priority: targets.length + 1,
      });
    }

    return targets;
  }

  public async discover(
    target: DiscoveryTarget,
    options?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    const fetchedAt = options?.nowIso ?? new Date().toISOString();
    const limit = Math.min(
      this.maxProductsPerStore,
      options?.pageSize ?? this.maxProductsPerStore,
    );

    let productUrls: string[] = [];
    let fallbackStoreName = target.storeId;

    if (target.targetId === "rappi-ssr:watchlist") {
      productUrls = [...this.extraProductUrls];
      fallbackStoreName = "Rappi Colombia";
    } else {
      const storeUrl = `${RAPPI_PUBLIC_BASE_URL}/tiendas/${target.storeId}`;
      this.logger(`Fetching public storefront '${storeUrl}'...`);
      const storeRes = await this.fetchFn(storeUrl, {
        headers: DEFAULT_HEADERS,
        redirect: "follow",
      });
      if (!storeRes.ok) {
        this.logger(
          `Storefront '${storeUrl}' returned HTTP ${String(storeRes.status)}. Skipping.`,
        );
        return {
          providerId: this.id,
          targetId: target.targetId,
          listings: [],
          hasMore: false,
          fetchedAt,
        };
      }
      const storeHtml = await storeRes.text();
      const parsedStore = parseStorefrontHtml(storeHtml);
      if (parsedStore.challengeDetected) {
        this.logger(
          `Security challenge detected on '${storeUrl}'. Halting politely without bypass.`,
        );
        return {
          providerId: this.id,
          targetId: target.targetId,
          listings: [],
          hasMore: false,
          fetchedAt,
        };
      }
      fallbackStoreName = parsedStore.storeName ?? target.storeId;
      productUrls = parsedStore.productPaths
        .slice(0, limit)
        .map((p) => `${RAPPI_PUBLIC_BASE_URL}${p}`);
    }

    const listings: DiscoveredListing[] = [];
    const seenIds = new Set<string>();

    for (let i = 0; i < productUrls.length; i += 1) {
      const productUrl = productUrls[i];
      if (!productUrl) continue;
      if (i > 0) {
        await delay(this.requestDelayMs);
      }
      try {
        const res = await this.fetchFn(productUrl, {
          headers: DEFAULT_HEADERS,
          redirect: "follow",
        });
        if (!res.ok) {
          continue;
        }
        const html = await res.text();
        const parsed = parseProductPageHtml({
          html,
          productUrl,
          providerId: this.id,
          storeId: target.storeId,
          fallbackStoreName,
          categorySlug: target.categorySlug,
          observedAtIso: fetchedAt,
        });
        if (parsed.challengeDetected) {
          this.logger(
            `Security challenge detected on '${productUrl}'. Stopping further requests for this target.`,
          );
          break;
        }
        if (parsed.listing && !seenIds.has(parsed.listing.variant.externalProductId)) {
          seenIds.add(parsed.listing.variant.externalProductId);
          listings.push(parsed.listing);
        }
      } catch (err: unknown) {
        this.logger(
          `Failed to fetch product '${productUrl}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      providerId: this.id,
      targetId: target.targetId,
      listings,
      hasMore: false,
      fetchedAt,
      totalAvailableInTarget: productUrls.length,
    };
  }
}
