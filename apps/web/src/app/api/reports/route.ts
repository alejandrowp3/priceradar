import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createCopAmount, formatCop } from "@priceradar/domain";
import { getReadOnlyDatabase, fetchSchedulerStatus } from "../../../lib/db";

export const dynamic = "force-dynamic";

interface WebReportOpportunity {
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

interface WebPriceReport {
  readonly generatedAt: string;
  readonly activeProvider: string;
  readonly totalDistinctProducts: number;
  readonly totalActiveObservations: number;
  readonly totalActiveOpportunities: number;
  readonly opportunities: readonly WebReportOpportunity[];
}

function escapeCsv(value: string | number): string {
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toMarkdown(report: WebPriceReport): string {
  const lines = [
    "# PriceRadar — Reporte de Precios y Oportunidades",
    "",
    `- **Fecha:** ${report.generatedAt}`,
    `- **Proveedor activo:** ${report.activeProvider}`,
    `- **Productos monitoreados:** ${String(report.totalDistinctProducts)}`,
    `- **Observaciones registradas:** ${String(report.totalActiveObservations)}`,
    `- **Oportunidades activas:** ${String(report.totalActiveOpportunities)}`,
    "",
  ];

  if (report.opportunities.length === 0) {
    lines.push("No hay oportunidades activas registradas en este momento.");
  } else {
    lines.push("## Oportunidades Activas", "");
    for (const opp of report.opportunities) {
      lines.push(
        `- **${opp.productName}** (${opp.storeName}): ${formatCop(createCopAmount(opp.observedPriceCop))} *(antes ${formatCop(createCopAmount(opp.baselinePriceCop))}, ahorro ${formatCop(createCopAmount(opp.savingsCop))} / -${opp.discountPercentage.toFixed(1)}%)* — ${opp.labelEsCo}`,
      );
    }
  }

  return lines.join("\n");
}

function toCsv(report: WebPriceReport): string {
  const header = [
    "producto",
    "marca",
    "tienda",
    "precio_actual_cop",
    "precio_referencia_cop",
    "ahorro_cop",
    "descuento_pct",
    "tipo",
    "etiqueta",
  ].join(",");

  const rows = report.opportunities.map((opp) =>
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
      .map(escapeCsv)
      .join(","),
  );

  return [header, ...rows].join("\n");
}

/**
 * Authenticated report export endpoint (JSON, Markdown, CSV).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const format = request.nextUrl.searchParams.get("format")?.toLowerCase() ?? "json";
  const { dbExists, repo } = getReadOnlyDatabase();
  const schedulerStatus = fetchSchedulerStatus();

  const summary = dbExists && repo ? repo.getDashboardSummary() : null;
  const opps =
    dbExists && repo ? repo.listActiveOpportunities({ pageSize: 50 }).items : [];

  const report: WebPriceReport = {
    generatedAt: new Date().toISOString(),
    activeProvider:
      schedulerStatus?.activeProvider ??
      process.env.PRICERADAR_PROVIDER ??
      "rappi-public-ssr",
    totalDistinctProducts: summary?.counts.totalDistinctProducts ?? 0,
    totalActiveObservations: summary?.counts.totalActiveObservations ?? 0,
    totalActiveOpportunities: summary?.counts.activeOpportunitiesCount ?? 0,
    opportunities: opps.map((opp) => ({
      productName: opp.productName,
      brand: opp.brand ?? "Sin marca",
      storeName: opp.storeName,
      observedPriceCop: opp.observedPriceCop,
      baselinePriceCop: opp.baselinePriceCop,
      savingsCop: opp.savingsCop,
      discountPercentage: opp.discountPercentage,
      opportunityType: opp.opportunityType,
      labelEsCo: opp.labelEsCo,
    })),
  };

  if (format === "markdown" || format === "md") {
    return new NextResponse(toMarkdown(report), {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": 'attachment; filename="priceradar-report.md"',
        "cache-control": "no-store, max-age=0",
      },
    });
  }

  if (format === "csv") {
    return new NextResponse(toCsv(report), {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="priceradar-report.csv"',
        "cache-control": "no-store, max-age=0",
      },
    });
  }

  return NextResponse.json(report, {
    status: 200,
    headers: {
      "cache-control": "no-store, max-age=0",
    },
  });
}
