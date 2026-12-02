import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RappiPublicSsrProvider } from "@priceradar/providers";
import { SqlitePrivateHistoryRepository } from "@priceradar/database";
import { CloudScheduler } from "../src/cloud-scheduler.ts";
import {
  dispatchScanReportNotifications,
  formatReportCsv,
  formatReportMarkdown,
  type PriceRadarScanReport,
} from "../src/report-notifier.ts";

const STORE_HTML = `<html><head><script type="application/ld+json">{"@type":"Store","name":"Turbo, Laureles"}</script></head><body><a href="/p/cafe-huila-500g-1001">Café Huila 500g</a></body></html>`;
const PRODUCT_HTML = `<html><head><script type="application/ld+json">{"@type":"Product","name":"Café Huila 500g","url":"https://www.rappi.com.co/p/cafe-huila-500g-1001","sku":"1001","brand":{"@type":"Brand","name":"Huila"},"offers":{"@type":"AggregateOffer","lowPrice":"24000","highPrice":"32000","priceCurrency":"COP","availability":"https://schema.org/InStock","seller":{"@type":"Organization","name":"Turbo"}}}</script></head><body></body></html>`;

describe("Automated Report Notifier & Rappi SSR Scheduler Integration (P6)", () => {
  let tempDir: string;
  let dbPath: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "priceradar-report-test-"));
    dbPath = path.join(tempDir, "private-history.sqlite");
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("formats scan reports cleanly as Spanish Markdown and CSV", () => {
    const sampleReport: PriceRadarScanReport = {
      generatedAt: "2026-12-02T12:00:00.000Z",
      scanRunId: "cloud-sched-123",
      providerId: "rappi-public-ssr",
      scanStatus: "SUCCEEDED",
      observationsInserted: 12,
      observationsSkippedDuplicate: 0,
      newOpportunitiesInserted: 1,
      totalDistinctProducts: 12,
      totalActiveObservations: 12,
      totalActiveOpportunities: 1,
      topOpportunities: [
        {
          productName: "Café Huila 500g",
          brand: "Huila",
          storeName: "Turbo",
          observedPriceCop: 24000,
          baselinePriceCop: 32000,
          savingsCop: 8000,
          discountPercentage: 25.0,
          opportunityType: "DECLARED_DISCOUNT",
          labelEsCo: "Descuento declarado",
        },
      ],
    };

    const md = formatReportMarkdown(sampleReport);
    expect(md).toContain("PriceRadar — Reporte Automático de Precios");
    expect(md).toContain("Café Huila 500g");
    expect(md).toContain("-25.0%");

    const csv = formatReportCsv(sampleReport);
    expect(csv).toContain("producto,marca,tienda,precio_actual_cop");
    expect(csv).toContain("Café Huila 500g,Huila,Turbo,24000,32000,8000,25.0");
  });

  it("dispatches notifications to Telegram and Webhook when configured", async () => {
    const calls: { url: string; body: string }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const report: PriceRadarScanReport = {
      generatedAt: "2026-12-02T12:00:00.000Z",
      scanRunId: "cloud-sched-999",
      providerId: "rappi-public-ssr",
      scanStatus: "SUCCEEDED",
      observationsInserted: 5,
      observationsSkippedDuplicate: 0,
      newOpportunitiesInserted: 1,
      totalDistinctProducts: 5,
      totalActiveObservations: 5,
      totalActiveOpportunities: 1,
      topOpportunities: [],
    };

    const result = await dispatchScanReportNotifications(report, {
      env: {
        PRICERADAR_TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
        PRICERADAR_TELEGRAM_CHAT_ID: "987654321",
        PRICERADAR_REPORT_WEBHOOK_URL: "https://hooks.example.com/priceradar",
      },
      fetchFn: mockFetch,
    });

    expect(result.telegramSent).toBe(true);
    expect(result.webhookSent).toBe(true);
    expect(result.errors).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain("api.telegram.org/bot123456:TEST_TOKEN/sendMessage");
    expect(calls[1]?.url).toBe("https://hooks.example.com/priceradar");
  });

  it("skips notifications when PRICERADAR_NOTIFY_ONLY_ON_OPPORTUNITIES=true and no opportunities exist", async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      return new Response("ok", { status: 200 });
    };

    const report: PriceRadarScanReport = {
      generatedAt: "2026-12-02T12:00:00.000Z",
      scanRunId: "cloud-sched-000",
      providerId: "rappi-public-ssr",
      scanStatus: "SUCCEEDED",
      observationsInserted: 5,
      observationsSkippedDuplicate: 0,
      newOpportunitiesInserted: 0,
      totalDistinctProducts: 5,
      totalActiveObservations: 5,
      totalActiveOpportunities: 0,
      topOpportunities: [],
    };

    const result = await dispatchScanReportNotifications(report, {
      env: {
        PRICERADAR_TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
        PRICERADAR_TELEGRAM_CHAT_ID: "987654321",
        PRICERADAR_NOTIFY_ONLY_ON_OPPORTUNITIES: "true",
      },
      fetchFn: mockFetch,
    });

    expect(called).toBe(false);
    expect(result.skippedReason).toBe("NO_OPPORTUNITIES_TO_REPORT");
  });

  it("runs CloudScheduler with RappiPublicSsrProvider, persists PUBLIC_STOREFRONT_UNAUTHENTICATED, writes latest-report.json, and notifies", async () => {
    const mockRappiFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/tiendas/900130995-turbo-super")) {
        return new Response(STORE_HTML, { status: 200 });
      }
      if (url.includes("/p/cafe-huila-500g-1001")) {
        return new Response(PRODUCT_HTML, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const notifiedUrls: string[] = [];
    const mockNotifyFetch: typeof fetch = async (input) => {
      notifiedUrls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    process.env.PRICERADAR_TELEGRAM_BOT_TOKEN = "999:FAKE";
    process.env.PRICERADAR_TELEGRAM_CHAT_ID = "111222";

    const provider = new RappiPublicSsrProvider({
      storeSlugs: ["900130995-turbo-super"],
      requestDelayMs: 0,
      fetchFn: mockRappiFetch,
    });

    const scheduler = new CloudScheduler({
      dbPath,
      scanOnStartup: false,
      providerMode: "rappi-public-ssr",
      provider,
      notificationFetchFn: mockNotifyFetch,
      logger: () => {},
    });

    const persistResult = await scheduler.executeScheduledScan();
    expect(persistResult).not.toBeNull();
    expect(persistResult?.persisted).toBe(true);
    expect(persistResult?.observationsInserted).toBe(1);
    expect(persistResult?.opportunitiesInserted).toBeGreaterThanOrEqual(1);

    // Verify SQLite persisted with PUBLIC_STOREFRONT_UNAUTHENTICATED
    const repo = new SqlitePrivateHistoryRepository(dbPath, { readOnly: true });
    const summary = repo.getDashboardSummary();
    expect(summary.counts.totalDistinctProducts).toBe(1);
    expect(summary.counts.totalActiveObservations).toBe(1);
    expect(summary.counts.activeOpportunitiesCount).toBeGreaterThanOrEqual(1);
    repo.close();

    // Verify latest-report.json was written atomically
    const reportFilePath = path.join(tempDir, "latest-report.json");
    expect(fs.existsSync(reportFilePath)).toBe(true);
    const savedReport = JSON.parse(
      fs.readFileSync(reportFilePath, "utf-8"),
    ) as PriceRadarScanReport;
    expect(savedReport.providerId).toBe("rappi-public-ssr");
    expect(savedReport.topOpportunities).toHaveLength(1);
    expect(savedReport.topOpportunities[0]?.observedPriceCop).toBe(24000);

    // Verify Telegram notification was sent
    expect(notifiedUrls).toHaveLength(1);
    expect(notifiedUrls[0]).toContain("api.telegram.org/bot999:FAKE/sendMessage");
  });
});
