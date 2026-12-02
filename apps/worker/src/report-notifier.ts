import fs from "node:fs";
import path from "node:path";
import type {
  DashboardOpportunityItem,
  DashboardSummary,
  PersistApprovedBatchResult,
} from "@priceradar/database";
import { createCopAmount, formatCop } from "@priceradar/domain";

export interface ReportOpportunityRow {
  readonly productName: string;
  readonly brand: string;
  readonly storeName: string;
  readonly observedPriceCop: number;
  readonly baselinePriceCop: number;
  readonly savingsCop: number;
  readonly discountPercentage: number;
  readonly opportunityType: string;
  readonly labelEsCo: string;
}

export interface PriceRadarScanReport {
  readonly generatedAt: string;
  readonly scanRunId: string;
  readonly providerId: string;
  readonly scanStatus: string;
  readonly observationsInserted: number;
  readonly observationsSkippedDuplicate: number;
  readonly newOpportunitiesInserted: number;
  readonly totalDistinctProducts: number;
  readonly totalActiveObservations: number;
  readonly totalActiveOpportunities: number;
  readonly topOpportunities: readonly ReportOpportunityRow[];
}

export interface NotificationDeliveryResult {
  readonly telegramSent: boolean;
  readonly webhookSent: boolean;
  readonly skippedReason?: string;
  readonly errors: readonly string[];
}

export function buildScanReport(params: {
  readonly scanRunId: string;
  readonly providerId: string;
  readonly persistResult: PersistApprovedBatchResult;
  readonly summary: DashboardSummary;
  readonly activeOpportunities: readonly DashboardOpportunityItem[];
  readonly generatedAt?: string;
}): PriceRadarScanReport {
  const topOpportunities: ReportOpportunityRow[] = params.activeOpportunities
    .slice(0, 10)
    .map((opp) => ({
      productName: opp.productName,
      brand: opp.brand ?? "Sin marca",
      storeName: opp.storeName,
      observedPriceCop: opp.observedPriceCop,
      baselinePriceCop: opp.baselinePriceCop,
      savingsCop: opp.savingsCop,
      discountPercentage: opp.discountPercentage,
      opportunityType: opp.opportunityType,
      labelEsCo: opp.labelEsCo,
    }));

  return {
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    scanRunId: params.scanRunId,
    providerId: params.providerId,
    scanStatus: params.persistResult.persisted ? "SUCCEEDED" : "FAILED",
    observationsInserted: params.persistResult.observationsInserted,
    observationsSkippedDuplicate: params.persistResult.observationsSkippedDuplicate,
    newOpportunitiesInserted: params.persistResult.opportunitiesInserted,
    totalDistinctProducts: params.summary.counts.totalDistinctProducts,
    totalActiveObservations: params.summary.counts.totalActiveObservations,
    totalActiveOpportunities: params.summary.counts.activeOpportunitiesCount,
    topOpportunities,
  };
}

export function formatReportMarkdown(report: PriceRadarScanReport): string {
  const lines: string[] = [
    `PriceRadar — Reporte Automático de Precios`,
    `Fecha: ${report.generatedAt}`,
    `Proveedor: ${report.providerId} | Estado: ${report.scanStatus}`,
    `Productos monitoreados: ${String(report.totalDistinctProducts)} | Observaciones nuevas: ${String(report.observationsInserted)} | Oportunidades activas: ${String(report.totalActiveOpportunities)}`,
  ];

  if (report.topOpportunities.length === 0) {
    lines.push("", "Sin nuevas bajadas de precio u oportunidades en este ciclo.");
  } else {
    lines.push("", "Top Oportunidades:");
    for (const opp of report.topOpportunities) {
      lines.push(
        `- ${opp.productName} (${opp.storeName}): ${formatCop(createCopAmount(opp.observedPriceCop))} (antes ${formatCop(createCopAmount(opp.baselinePriceCop))}, ahorro ${formatCop(createCopAmount(opp.savingsCop))} / -${opp.discountPercentage.toFixed(1)}%) — ${opp.labelEsCo}`,
      );
    }
  }

  return lines.join("\n");
}

function escapeCsvField(value: string | number): string {
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatReportCsv(report: PriceRadarScanReport): string {
  const headers = [
    "producto",
    "marca",
    "tienda",
    "precio_actual_cop",
    "precio_referencia_cop",
    "ahorro_cop",
    "descuento_pct",
    "tipo",
    "etiqueta",
  ];
  const rows = report.topOpportunities.map((opp) =>
    [
      opp.productName,
      opp.brand,
      opp.storeName,
      opp.observedPriceCop,
      opp.baselinePriceCop,
      opp.savingsCop,
      opp.discountPercentage.toFixed(1),
      opp.opportunityType,
      opp.labelEsCo,
    ]
      .map(escapeCsvField)
      .join(","),
  );
  return [headers.join(","), ...rows].join("\n");
}

export function writeLatestReportFile(
  dbPath: string,
  report: PriceRadarScanReport,
): string {
  const dir = path.dirname(path.resolve(dbPath));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const reportPath = path.join(dir, "latest-report.json");
  const tmpPath = `${reportPath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  fs.writeFileSync(tmpPath, JSON.stringify(report, null, 2), "utf-8");
  fs.renameSync(tmpPath, reportPath);
  return reportPath;
}

export async function dispatchScanReportNotifications(
  report: PriceRadarScanReport,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchFn?: typeof fetch;
    readonly logger?: (message: string) => void;
  },
): Promise<NotificationDeliveryResult> {
  const env = options?.env ?? process.env;
  const fetchFn = options?.fetchFn ?? fetch;
  const logger = options?.logger ?? (() => {});

  const telegramToken = env.PRICERADAR_TELEGRAM_BOT_TOKEN?.trim();
  const telegramChatId = env.PRICERADAR_TELEGRAM_CHAT_ID?.trim();
  const webhookUrl = env.PRICERADAR_REPORT_WEBHOOK_URL?.trim();
  const onlyOnOpportunities =
    env.PRICERADAR_NOTIFY_ONLY_ON_OPPORTUNITIES?.trim().toLowerCase() === "true";

  if (!telegramToken && !webhookUrl) {
    return {
      telegramSent: false,
      webhookSent: false,
      skippedReason: "NO_CHANNELS_CONFIGURED",
      errors: [],
    };
  }

  if (
    onlyOnOpportunities &&
    report.newOpportunitiesInserted === 0 &&
    report.topOpportunities.length === 0
  ) {
    return {
      telegramSent: false,
      webhookSent: false,
      skippedReason: "NO_OPPORTUNITIES_TO_REPORT",
      errors: [],
    };
  }

  let telegramSent = false;
  let webhookSent = false;
  const errors: string[] = [];

  if (telegramToken && telegramChatId) {
    try {
      const text = formatReportMarkdown(report).slice(0, 4000);
      const res = await fetchFn(
        `https://api.telegram.org/bot${telegramToken}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: telegramChatId,
            text,
            disable_web_page_preview: true,
          }),
        },
      );
      if (res.ok) {
        telegramSent = true;
        logger("Sent automated scan report to Telegram.");
      } else {
        errors.push(`Telegram API returned HTTP ${String(res.status)}`);
      }
    } catch (err: unknown) {
      errors.push(
        `Telegram delivery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (webhookUrl) {
    try {
      const res = await fetchFn(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: "priceradar.scan_report",
          report,
          markdown: formatReportMarkdown(report),
        }),
      });
      if (res.ok) {
        webhookSent = true;
        logger("Sent automated scan report to configured webhook.");
      } else {
        errors.push(`Webhook returned HTTP ${String(res.status)}`);
      }
    } catch (err: unknown) {
      errors.push(
        `Webhook delivery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { telegramSent, webhookSent, errors };
}
