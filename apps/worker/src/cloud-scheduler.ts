import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PRIVATE_SQLITE_DB_PATH,
  SqlitePrivateHistoryRepository,
} from "@priceradar/database";
import type {
  SupervisedPersistenceContextInput,
  PersistApprovedBatchResult,
} from "@priceradar/database";
import type { DiscoveredListing } from "@priceradar/domain";
import {
  FixtureCatalogProvider,
  RappiPublicSsrProvider,
  type CatalogProvider,
} from "@priceradar/providers";
import {
  buildScanReport,
  dispatchScanReportNotifications,
  writeLatestReportFile,
} from "./report-notifier.ts";

export type CloudProviderMode = "rappi-public-ssr" | "fixture-colombia";

export function resolveCloudProviderMode(
  env: NodeJS.ProcessEnv = process.env,
): CloudProviderMode {
  const configured = env.PRICERADAR_PROVIDER?.trim().toLowerCase();
  if (configured === "rappi-public-ssr" || configured === "rappi") {
    return "rappi-public-ssr";
  }
  if (configured === "fixture-colombia" || configured === "fixture") {
    return "fixture-colombia";
  }
  const isTestOrSimulatedCi =
    env.CI === "true" ||
    env.NODE_ENV === "test" ||
    Boolean(env.VITEST) ||
    env.PRICERADAR_PERSISTENCE_TIER === "SIMULATED_CI_VOLUME";
  return isTestOrSimulatedCi ? "fixture-colombia" : "rappi-public-ssr";
}

export interface CloudSchedulerOptions {
  readonly dbPath?: string;
  readonly intervalMinutes?: number;
  readonly scanOnStartup?: boolean;
  readonly statusFilePath?: string;
  readonly logger?: (message: string) => void;
  readonly leaseTtlMs?: number;
  readonly leaseRenewalIntervalMs?: number;
  readonly providerMode?: CloudProviderMode;
  readonly provider?: CatalogProvider;
  readonly notificationFetchFn?: typeof fetch;
}

export interface CloudSchedulerStatus {
  readonly isRunning: boolean;
  readonly isScanning: boolean;
  readonly totalScansExecuted: number;
  readonly lastHeartbeatAt: string;
  readonly lastScanStartedAt?: string;
  readonly lastScanCompletedAt?: string;
  readonly lastScanStatus?: string;
  readonly nextScheduledScanAt?: string;
  readonly intervalMinutes: number;
  readonly activeProvider: string;
  readonly lastErrorSummary?: string;
  readonly isStale?: boolean;
}

const VALID_TEST_CTX_HASH = "ctx-88be5762563932c5";
const PUBLIC_SSR_CTX_HASH = "ctx-0000000000000001";

export class CloudScheduler {
  private readonly dbPath: string;
  private readonly intervalMinutes: number;
  private readonly scanOnStartup: boolean;
  private readonly statusFilePath: string;
  private readonly logger: (message: string) => void;
  private readonly leaseTtlMs: number;
  private readonly leaseRenewalIntervalMs: number;
  private readonly providerMode: CloudProviderMode;
  private readonly customProvider: CatalogProvider | undefined;
  private readonly notificationFetchFn: typeof fetch | undefined;
  private timer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private isScanning = false;
  private isRunning = false;
  private totalScansExecuted = 0;
  private lastScanStartedAt: string | undefined = undefined;
  private lastScanCompletedAt: string | undefined = undefined;
  private lastScanStatus: string | undefined = undefined;
  private nextScheduledScanAt: string | undefined = undefined;
  private lastErrorSummary: string | undefined = undefined;
  private simulationStep = 0;

  constructor(options: CloudSchedulerOptions = {}) {
    this.dbPath = path.resolve(
      options.dbPath ??
        process.env.PRICERADAR_SQLITE_PATH ??
        DEFAULT_PRIVATE_SQLITE_DB_PATH,
    );
    this.intervalMinutes = Math.max(
      1,
      options.intervalMinutes ??
        Number(process.env.PRICERADAR_SCHEDULE_INTERVAL_MINUTES ?? 60),
    );
    this.scanOnStartup =
      options.scanOnStartup ?? process.env.PRICERADAR_SCAN_ON_STARTUP !== "false";
    this.statusFilePath =
      options.statusFilePath ??
      path.join(path.dirname(this.dbPath), "scheduler-status.json");
    this.logger =
      options.logger ??
      ((msg: string) => {
        console.log(`[CloudScheduler] ${msg}`);
      });
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.leaseRenewalIntervalMs =
      options.leaseRenewalIntervalMs ?? Math.max(5_000, Math.floor(this.leaseTtlMs / 4));
    this.customProvider = options.provider;
    this.providerMode =
      options.providerMode ??
      (options.provider?.id === "rappi-public-ssr"
        ? "rappi-public-ssr"
        : options.provider
          ? "fixture-colombia"
          : resolveCloudProviderMode());
    this.notificationFetchFn = options.notificationFetchFn;
  }

  public getStatus(): CloudSchedulerStatus {
    return {
      isRunning: this.isRunning,
      isScanning: this.isScanning,
      totalScansExecuted: this.totalScansExecuted,
      lastHeartbeatAt: new Date().toISOString(),
      ...(this.lastScanStartedAt ? { lastScanStartedAt: this.lastScanStartedAt } : {}),
      ...(this.lastScanCompletedAt
        ? { lastScanCompletedAt: this.lastScanCompletedAt }
        : {}),
      ...(this.lastScanStatus ? { lastScanStatus: this.lastScanStatus } : {}),
      ...(this.nextScheduledScanAt
        ? { nextScheduledScanAt: this.nextScheduledScanAt }
        : {}),
      intervalMinutes: this.intervalMinutes,
      activeProvider: this.providerMode,
      ...(this.lastErrorSummary ? { lastErrorSummary: this.lastErrorSummary } : {}),
    };
  }

  /**
   * Writes the scheduler status atomically using temporary file + rename (`F7-05`).
   */
  public writeStatusFile(): void {
    try {
      const dir = path.dirname(this.statusFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.statusFilePath}.tmp.${String(process.pid)}.${String(Date.now())}`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.getStatus(), null, 2), "utf-8");
      fs.renameSync(tmpPath, this.statusFilePath);
    } catch (err: unknown) {
      // Non-fatal logging for status file write
      this.logger(`Warning: failed to write scheduler status file: ${String(err)}`);
    }
  }

  public async start(): Promise<this> {
    if (this.isRunning) {
      return this;
    }

    this.isRunning = true;
    this.scheduleNext();

    // Start periodic heartbeat timer (15s interval) (F7-05)
    this.heartbeatTimer = setInterval(() => {
      if (this.isRunning) {
        this.writeStatusFile();
      }
    }, 15_000);
    this.heartbeatTimer.unref();

    this.writeStatusFile();

    this.logger(
      `Started cloud scheduler. Interval: ${String(this.intervalMinutes)}m. DB: ${this.dbPath}`,
    );

    if (this.scanOnStartup) {
      this.logger("Executing initial startup collection scan...");
      await this.executeScheduledScan();
    }

    return this;
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.isRunning = false;
    this.nextScheduledScanAt = undefined;
    this.writeStatusFile();
    this.logger("Stopped cloud scheduler.");
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }

    const nextDate = new Date(Date.now() + this.intervalMinutes * 60 * 1000);
    this.nextScheduledScanAt = nextDate.toISOString();

    this.timer = setInterval(
      () => {
        void this.executeScheduledScan();
        this.scheduleNext();
      },
      this.intervalMinutes * 60 * 1000,
    );
  }

  /**
   * Executes one deterministic collection scan cycle.
   * Milestone 1 collects deterministic data from FixtureCatalogProvider and persists it.
   * F7-03: Fictional observations are explicitly labeled as DEMO_FIXTURE and UNVERIFIED_DEMO_FIXTURE.
   * F7-06: Distributed worker lock prevents duplicate replicas from executing concurrently.
   */
  public async executeScheduledScan(): Promise<PersistApprovedBatchResult | null> {
    if (this.isScanning) {
      this.logger("Previous scan still in progress. Skipping overlapping execution.");
      return null;
    }

    this.isScanning = true;
    const nowIso = new Date().toISOString();
    this.lastScanStartedAt = nowIso;
    const scanRunId = `cloud-sched-${String(Date.now())}`;
    const lockKey = "cloud-scheduler:leader-scan-lock";
    let repo: SqlitePrivateHistoryRepository | null = null;
    let lockAcquired = false;
    let renewalTimer: NodeJS.Timeout | null = null;
    let lockOwnershipLost = false;

    try {
      this.logger(`Starting scheduled collection run '${scanRunId}'...`);

      // Ensure directory exists
      const dbDir = path.dirname(this.dbPath);
      if (!fs.existsSync(dbDir)) {
        fs.mkdirSync(dbDir, { recursive: true });
      }

      repo = new SqlitePrivateHistoryRepository(this.dbPath);

      // F7-06 & F7-09: Acquire multi-replica worker lock with renewable lease TTL
      lockAcquired = repo.acquireWorkerLock(lockKey, scanRunId, this.leaseTtlMs, nowIso);
      if (!lockAcquired) {
        this.logger(
          `Another worker holds scheduler lock '${lockKey}'. Skipping this scan cycle (SKIPPED_LOCKED).`,
        );
        this.lastScanStatus = "SKIPPED_LOCKED";
        this.lastScanCompletedAt = new Date().toISOString();
        this.writeStatusFile();
        return null;
      }

      // F7-09: Active lease renewal timer during long scanning operations
      renewalTimer = setInterval(() => {
        if (!repo) return;
        try {
          const renewed = repo.renewWorkerLock(lockKey, scanRunId, this.leaseTtlMs);
          if (!renewed) {
            lockOwnershipLost = true;
            this.logger(
              `WARNING: Worker lock '${lockKey}' for '${scanRunId}' could not be renewed (ownership lost or expired).`,
            );
          }
        } catch (err: unknown) {
          lockOwnershipLost = true;
          this.logger(
            `ERROR: Failed to renew worker lock '${lockKey}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }, this.leaseRenewalIntervalMs);

      const provider: CatalogProvider =
        this.customProvider ??
        (this.providerMode === "rappi-public-ssr"
          ? new RappiPublicSsrProvider({ logger: this.logger })
          : new FixtureCatalogProvider());

      const isPublicSsr = provider.id === "rappi-public-ssr";

      // Collect from configured targets
      const targets = provider.getDefaultTargets();
      const allListings: DiscoveredListing[] = [];

      for (const target of targets) {
        const result = await provider.discover(target, {
          simulationStep: this.simulationStep,
          nowIso,
          pageSize: 25,
        });
        allListings.push(...result.listings);
      }

      if (!isPublicSsr) {
        this.simulationStep = (this.simulationStep + 1) % 3;
      }

      // F7-09: Guard against lease expiration/theft prior to attempting persistence
      if (lockOwnershipLost || !repo.isWorkerLockHeldBy(lockKey, scanRunId)) {
        throw new Error(
          `Worker lock '${lockKey}' was lost or expired during scan run '${scanRunId}'. Persistence aborted.`,
        );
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
              viewKey: "/cloud-scheduled/rappi-public-ssr",
              pageKind: "STORE_SUBPATH",
              labelSource: "OWNER_PROVIDED",
              ownerLabel: "Colección Automática Rappi (Catálogo Público SSR)",
            },
          }
        : {
            // F7-03: Explicitly synthetic demo context and unverified demo verdict
            scanRunId,
            observedAtIso: nowIso,
            gateStatus: "VERIFIED_ACTIVE_SELECTION",
            hasSecurityChallenge: false,
            isLoginRequired: false,
            isDeliveryContextVerified: false,
            citySlug: "bogota",
            cityName: "Bogotá D.C. (Demo)",
            fulfillmentContextHash: VALID_TEST_CTX_HASH,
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
              viewKey: "/cloud-scheduled/fixture-colombia",
              pageKind: "STORE_SUBPATH",
              labelSource: "OWNER_PROVIDED",
              ownerLabel: "Colección Programada en Nube (Demo Sintético)",
            },
          };

      const persistResult = repo.persistApprovedInspectionBatch(context, {
        ownerConfirmed: true,
        requiredWorkerLock: {
          lockKey,
          holderId: scanRunId,
        },
      });

      this.totalScansExecuted += 1;
      this.lastScanCompletedAt = new Date().toISOString();
      this.lastScanStatus = persistResult.persisted ? "SUCCEEDED" : "FAILED";
      this.lastErrorSummary = persistResult.errorSummary ?? undefined;

      this.logger(
        `Scheduled run '${scanRunId}' (${provider.id}) completed: ${persistResult.reason} (inserted ${String(persistResult.observationsInserted)} observations, ${String(persistResult.opportunitiesInserted)} opportunities).`,
      );

      // P6: Generate report file and dispatch automated notifications (non-fatal)
      try {
        const summary = repo.getDashboardSummary();
        const activeOpps = repo.listActiveOpportunities({ pageSize: 10 });
        const report = buildScanReport({
          scanRunId,
          providerId: provider.id,
          persistResult,
          summary,
          activeOpportunities: activeOpps.items,
        });
        writeLatestReportFile(this.dbPath, report);
        const delivery = await dispatchScanReportNotifications(report, {
          logger: this.logger,
          ...(this.notificationFetchFn ? { fetchFn: this.notificationFetchFn } : {}),
        });
        if (delivery.errors.length > 0) {
          this.logger(`Notification warning: ${delivery.errors.join("; ")}`);
        }
      } catch (reportErr: unknown) {
        this.logger(
          `Warning: failed to generate or send scan report: ${reportErr instanceof Error ? reportErr.message : String(reportErr)}`,
        );
      }

      this.writeStatusFile();
      return persistResult;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.lastScanCompletedAt = new Date().toISOString();
      this.lastScanStatus = "FAILED";
      this.lastErrorSummary = errorMsg;
      this.logger(`Error during scheduled scan '${scanRunId}': ${errorMsg}`);
      this.writeStatusFile();
      return null;
    } finally {
      if (renewalTimer) {
        clearInterval(renewalTimer);
      }
      if (repo) {
        if (lockAcquired) {
          try {
            repo.releaseWorkerLock(lockKey, scanRunId);
          } catch {
            // best-effort lock release
          }
        }
        repo.close();
      }
      this.isScanning = false;
    }
  }
}
