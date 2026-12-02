import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  SqlitePrivateHistoryRepository,
  type SupervisedPersistenceContextInput,
} from "@priceradar/database";
import type { DiscoveredListing } from "@priceradar/domain";
import {
  FixtureCatalogProvider,
  RappiPublicSsrProvider,
  type CatalogProvider,
} from "@priceradar/providers";
import { getDatabasePath } from "../../../../lib/db";

export const dynamic = "force-dynamic";

const PUBLIC_SSR_CTX_HASH = "ctx-0000000000000001";
const VALID_DEMO_CTX_HASH = "ctx-88be5762563932c5";

/**
 * Authenticated on-demand scan trigger endpoint (`POST /api/scans/trigger`).
 * Protected by middleware Basic Auth and coordinated with CloudScheduler via SQLite worker lock.
 */
export async function POST(): Promise<NextResponse> {
  const dbPath = path.resolve(getDatabasePath());
  const scanRunId = `web-manual-${String(Date.now())}`;
  const lockKey = "cloud-scheduler:leader-scan-lock";
  const nowIso = new Date().toISOString();

  let repo: SqlitePrivateHistoryRepository | null = null;
  let lockAcquired = false;

  try {
    const dbDir = path.dirname(dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    repo = new SqlitePrivateHistoryRepository(dbPath);
    lockAcquired = repo.acquireWorkerLock(lockKey, scanRunId, 90_000, nowIso);

    if (!lockAcquired) {
      return NextResponse.json(
        {
          ok: false,
          reason: "SCAN_ALREADY_IN_PROGRESS",
          message: "Ya hay un escaneo en ejecución. Intenta de nuevo en unos segundos.",
        },
        { status: 409, headers: { "cache-control": "no-store" } },
      );
    }

    const configuredProvider = (
      process.env.PRICERADAR_PROVIDER ?? "rappi-public-ssr"
    ).toLowerCase();
    const useFixture =
      configuredProvider === "fixture-colombia" || configuredProvider === "fixture";

    const provider: CatalogProvider = useFixture
      ? new FixtureCatalogProvider()
      : new RappiPublicSsrProvider();
    const isPublicSsr = provider.id === "rappi-public-ssr";

    const targets = provider.getDefaultTargets();
    const allListings: DiscoveredListing[] = [];

    for (const target of targets) {
      const result = await provider.discover(target, { nowIso, pageSize: 20 });
      allListings.push(...result.listings);
    }

    const context: SupervisedPersistenceContextInput = isPublicSsr
      ? {
          scanRunId,
          observedAtIso: nowIso,
          gateStatus: "VERIFIED_ACTIVE_SELECTION",
          hasSecurityChallenge: false,
          isLoginRequired: false,
          isDeliveryContextVerified: false,
          citySlug: "colombia-ssr",
          cityName: "Colombia (Catálogo Público SSR)",
          fulfillmentContextHash: PUBLIC_SSR_CTX_HASH,
          activeAddressSelection: "UNVERIFIED_SESSION_DEFAULT",
          cityAndNeighborhoodMetadata: "PUBLIC_SSR_CATALOG",
          servingStoreBranch: "RAPPI_PUBLIC_STOREFRONT",
          productCatalogContext: "PUBLIC_SSR_JSON_LD",
          pricingVerificationVerdict: "UNVERIFIED_STATIC_SEO_PRICING",
          navigationStates: {
            ADDRESS_SELECTED: false,
            STORE_OPENED_FROM_ADDRESS_CONTEXT: false,
            CATALOG_VISIBLE_IN_SESSION: true,
            ADDRESS_SPECIFIC_PRICING_VERIFIED: false,
          },
          candidatesDiscoveredCount: allListings.length,
          skippedMalformedCount: 0,
          duplicateSuppressedCount: 0,
          listings: allListings,
          isPublicStorefront: true,
          sourceView: {
            viewKey: "/web-manual/rappi-public-ssr",
            pageKind: "STORE_SUBPATH",
            labelSource: "OWNER_PROVIDED",
            ownerLabel: "Escaneo Manual desde Dashboard (Rappi SSR)",
          },
        }
      : {
          scanRunId,
          observedAtIso: nowIso,
          gateStatus: "VERIFIED_ACTIVE_SELECTION",
          hasSecurityChallenge: false,
          isLoginRequired: false,
          isDeliveryContextVerified: false,
          citySlug: "bogota",
          cityName: "Bogotá D.C. (Demo)",
          fulfillmentContextHash: VALID_DEMO_CTX_HASH,
          activeAddressSelection: "UNVERIFIED_SESSION_DEFAULT",
          cityAndNeighborhoodMetadata: "SYNTHETIC_DEMO_CONTEXT",
          servingStoreBranch: "DEMO_FIXTURE_STORE",
          productCatalogContext: "SYNTHETIC_DEMO_CATALOG",
          pricingVerificationVerdict: "UNVERIFIED_DEMO_FIXTURE",
          navigationStates: {
            ADDRESS_SELECTED: false,
            STORE_OPENED_FROM_ADDRESS_CONTEXT: false,
            CATALOG_VISIBLE_IN_SESSION: true,
            ADDRESS_SPECIFIC_PRICING_VERIFIED: false,
          },
          candidatesDiscoveredCount: allListings.length,
          skippedMalformedCount: 0,
          duplicateSuppressedCount: 0,
          listings: allListings,
          isDemoFixture: true,
          sourceView: {
            viewKey: "/web-manual/fixture-colombia",
            pageKind: "STORE_SUBPATH",
            labelSource: "OWNER_PROVIDED",
            ownerLabel: "Escaneo Manual desde Dashboard (Demo Sintético)",
          },
        };

    const persistResult = repo.persistApprovedInspectionBatch(context, {
      ownerConfirmed: true,
      requiredWorkerLock: {
        lockKey,
        holderId: scanRunId,
      },
    });

    return NextResponse.json(
      {
        ok: persistResult.persisted,
        scanRunId,
        providerId: provider.id,
        reason: persistResult.reason,
        observationsInserted: persistResult.observationsInserted,
        opportunitiesInserted: persistResult.opportunitiesInserted,
        listingsDiscovered: allListings.length,
      },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch (err: unknown) {
    return NextResponse.json(
      {
        ok: false,
        reason: "SCAN_FAILED",
        message: err instanceof Error ? err.message : String(err),
      },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  } finally {
    if (repo) {
      if (lockAcquired) {
        try {
          repo.releaseWorkerLock(lockKey, scanRunId);
        } catch {
          // ignore release error
        }
      }
      repo.close();
    }
  }
}
