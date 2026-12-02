import { describe, expect, it } from "vitest";
import {
  RappiPublicSsrProvider,
  detectHtmlSecurityChallenge,
  parsePackagingFromTitle,
  parseProductPageHtml,
  parseStorefrontHtml,
} from "../src/rappi-public-ssr-provider.ts";

const SAMPLE_STORE_HTML = `<!DOCTYPE html>
<html>
<head>
  <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"Store","name":"Turbo, Laureles","url":"https://www.rappi.com.co/tiendas/900130995-turbo-super"}
  </script>
</head>
<body>
  <section aria-labelledby="store-product-links-title">
    <ul>
      <li><a href="/p/tami-vasos-desechables-207ml-25un-38728">Tami Vasos Desechables 207ml 25un</a></li>
      <li><a href="/p/cafe-sello-rojo-500g-99102">Café Sello Rojo 500g</a></li>
      <li><a href="/p/tami-vasos-desechables-207ml-25un-38728">Duplicate link</a></li>
    </ul>
  </section>
</body>
</html>`;

const SAMPLE_PRODUCT_HTML_1 = `<!DOCTYPE html>
<html>
<head>
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "Tami Vasos Desechables 207ml 25un",
      "url": "https://www.rappi.com.co/p/tami-vasos-desechables-207ml-25un-38728?utm_source=seo",
      "image": ["https://images.rappi.com/products/38728_1.png"],
      "sku": "38728",
      "brand": { "@type": "Brand", "name": "Tami" },
      "offers": {
        "@type": "Offer",
        "price": "5800.00",
        "priceCurrency": "COP",
        "availability": "https://schema.org/InStock",
        "seller": { "@type": "Organization", "name": "Carulla" }
      }
    }
  </script>
</head>
<body></body>
</html>`;

const SAMPLE_PRODUCT_HTML_2 = `<!DOCTYPE html>
<html>
<head>
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "Café Sello Rojo 500g",
      "url": "https://www.rappi.com.co/p/cafe-sello-rojo-500g-99102",
      "sku": "99102",
      "brand": { "@type": "Brand", "name": "Sello Rojo" },
      "offers": {
        "@type": "AggregateOffer",
        "lowPrice": "18900",
        "highPrice": "22500",
        "priceCurrency": "COP",
        "availability": "https://schema.org/InStock"
      }
    }
  </script>
</head>
<body></body>
</html>`;

describe("RappiPublicSsrProvider (P6 Automated Public SSR Catalog)", () => {
  it("parses storefront HTML JSON-LD and deduplicates /p/ product paths", () => {
    const parsed = parseStorefrontHtml(SAMPLE_STORE_HTML);
    expect(parsed.challengeDetected).toBe(false);
    expect(parsed.storeName).toBe("Turbo, Laureles");
    expect(parsed.productPaths).toEqual([
      "/p/tami-vasos-desechables-207ml-25un-38728",
      "/p/cafe-sello-rojo-500g-99102",
    ]);
  });

  it("parses packaging units accurately from Spanish grocery titles", () => {
    expect(parsePackagingFromTitle("Café Sello Rojo 500g")).toEqual({
      packagingLabel: "500 g",
      unitQuantity: 500,
      unitType: "g",
    });
    expect(parsePackagingFromTitle("Arroz Diana 1.5 kg")).toEqual({
      packagingLabel: "1.5 kg",
      unitQuantity: 1.5,
      unitType: "kg",
    });
    expect(parsePackagingFromTitle("Tami Vasos 207ml 25un")).toEqual({
      packagingLabel: "207 ml",
      unitQuantity: 207,
      unitType: "ml",
    });
    expect(parsePackagingFromTitle("Pitillos x 40 Unidades")).toEqual({
      packagingLabel: "40 un",
      unitQuantity: 40,
      unitType: "unit",
    });
  });

  it("parses product JSON-LD into integer COP DiscoveredListing and strips query strings", () => {
    const res = parseProductPageHtml({
      html: SAMPLE_PRODUCT_HTML_1,
      productUrl: "https://www.rappi.com.co/p/tami-vasos-desechables-207ml-25un-38728",
      providerId: "rappi-public-ssr",
      storeId: "900130995-turbo-super",
      fallbackStoreName: "Turbo, Laureles",
      categorySlug: "supermercados",
      observedAtIso: "2026-12-02T12:00:00.000Z",
    });

    expect(res.challengeDetected).toBe(false);
    expect(res.listing).not.toBeNull();
    expect(res.listing?.observedPriceCop).toBe(5800);
    expect(res.listing?.variant.externalProductId).toBe("38728");
    expect(res.listing?.variant.brand).toBe("Tami");
    expect(res.listing?.variant.productUrl).toBe(
      "https://www.rappi.com.co/p/tami-vasos-desechables-207ml-25un-38728",
    );
    expect(res.listing?.store.name).toBe("Carulla");
    expect(res.listing?.availability).toBe("IN_STOCK");
    expect(res.listing?.provenance).toBe("PUBLIC_STOREFRONT_UNAUTHENTICATED");
  });

  it("extracts AggregateOffer lowPrice and highPrice as declaredReferencePriceCop", () => {
    const res = parseProductPageHtml({
      html: SAMPLE_PRODUCT_HTML_2,
      productUrl: "https://www.rappi.com.co/p/cafe-sello-rojo-500g-99102",
      providerId: "rappi-public-ssr",
      storeId: "900130995-turbo-super",
      fallbackStoreName: "Turbo, Laureles",
      categorySlug: "supermercados",
      observedAtIso: "2026-12-02T12:00:00.000Z",
    });

    expect(res.listing?.observedPriceCop).toBe(18900);
    expect(res.listing?.declaredReferencePriceCop).toBe(22500);
    expect(res.listing?.store.name).toBe("Turbo, Laureles");
  });

  it("detects Cloudflare/CAPTCHA security challenges and halts politely", () => {
    const challengeHtml =
      "<html><title>Just a moment...</title><div class='cf-turnstile'></div></html>";
    expect(detectHtmlSecurityChallenge(challengeHtml)).toBe(true);
    const parsedStore = parseStorefrontHtml(challengeHtml);
    expect(parsedStore.challengeDetected).toBe(true);
    expect(parsedStore.productPaths).toEqual([]);
  });

  it("discovers real listings across storefront and watchlist targets with injectable fetch", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/tiendas/900130995-turbo-super")) {
        return new Response(SAMPLE_STORE_HTML, { status: 200 });
      }
      if (url.includes("38728")) {
        return new Response(SAMPLE_PRODUCT_HTML_1, { status: 200 });
      }
      if (url.includes("99102")) {
        return new Response(SAMPLE_PRODUCT_HTML_2, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const provider = new RappiPublicSsrProvider({
      storeSlugs: ["900130995-turbo-super"],
      extraProductUrls: ["https://www.rappi.com.co/p/cafe-sello-rojo-500g-99102"],
      maxProductsPerStore: 10,
      requestDelayMs: 0,
      fetchFn: mockFetch,
    });

    const targets = provider.getDefaultTargets();
    expect(targets).toHaveLength(2);
    const [storeTarget, watchlistTarget] = targets;
    expect(storeTarget).toBeDefined();
    expect(watchlistTarget).toBeDefined();
    if (!storeTarget || !watchlistTarget) {
      throw new Error("Expected two targets");
    }

    const storeResult = await provider.discover(storeTarget, {
      nowIso: "2026-12-02T12:00:00.000Z",
    });
    expect(storeResult.listings).toHaveLength(2);
    expect(storeResult.listings.map((l) => l.observedPriceCop)).toEqual([5800, 18900]);

    const watchlistResult = await provider.discover(watchlistTarget, {
      nowIso: "2026-12-02T12:00:00.000Z",
    });
    expect(watchlistResult.listings).toHaveLength(1);
    expect(watchlistResult.listings[0]?.variant.externalProductId).toBe("99102");
  });
});
