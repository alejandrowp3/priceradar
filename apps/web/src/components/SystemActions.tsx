"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface SystemActionsProps {
  readonly activeProvider: string;
  readonly telegramConfigured: boolean;
  readonly webhookConfigured: boolean;
}

export function SystemActions({
  activeProvider,
  telegramConfigured,
  webhookConfigured,
}: SystemActionsProps) {
  const router = useRouter();
  const [isTriggering, setIsTriggering] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  async function handleTriggerScan() {
    setIsTriggering(true);
    setFeedback(null);
    setIsError(false);

    try {
      const res = await fetch("/api/scans/trigger", {
        method: "POST",
      });
      const data = (await res.json()) as {
        ok?: boolean;
        observationsInserted?: number;
        opportunitiesInserted?: number;
        listingsDiscovered?: number;
        message?: string;
        reason?: string;
      };

      if (!res.ok || !data.ok) {
        setIsError(true);
        setFeedback(
          data.message ?? `No se pudo completar el escaneo (${data.reason ?? "error"}).`,
        );
      } else {
        setFeedback(
          `Escaneo completado: ${String(data.listingsDiscovered ?? 0)} productos leídos, ${String(data.observationsInserted ?? 0)} observaciones nuevas, ${String(data.opportunitiesInserted ?? 0)} oportunidades.`,
        );
        router.refresh();
      }
    } catch (err: unknown) {
      setIsError(true);
      setFeedback(
        `Error de red al disparar escaneo: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setIsTriggering(false);
    }
  }

  return (
    <div
      style={{
        backgroundColor: "var(--surface)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-md)",
        padding: "1.25rem",
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.75rem",
        }}
      >
        <div>
          <h2
            style={{
              fontSize: "1rem",
              fontWeight: 600,
              color: "var(--text-primary)",
              marginBottom: "0.25rem",
            }}
          >
            Acciones Rápidas y Reportes Automáticos
          </h2>
          <p style={{ fontSize: "0.8125rem", color: "var(--text-secondary)" }}>
            Proveedor activo: <strong>{activeProvider}</strong> · Telegram:{" "}
            <strong>{telegramConfigured ? "Activo" : "No configurado"}</strong> · Webhook:{" "}
            <strong>{webhookConfigured ? "Activo" : "No configurado"}</strong>
          </p>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
          <button
            type="button"
            onClick={() => void handleTriggerScan()}
            disabled={isTriggering}
            style={{
              backgroundColor: "var(--accent)",
              color: "#ffffff",
              border: "none",
              borderRadius: "var(--radius-sm)",
              padding: "0.5rem 0.9rem",
              fontSize: "0.8125rem",
              fontWeight: 600,
              cursor: isTriggering ? "not-allowed" : "pointer",
              opacity: isTriggering ? 0.7 : 1,
            }}
          >
            {isTriggering ? "Escaneando..." : "Escanear ahora"}
          </button>

          <a
            href="/api/reports?format=csv"
            style={{
              backgroundColor: "transparent",
              color: "var(--text-primary)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "0.5rem 0.9rem",
              fontSize: "0.8125rem",
              fontWeight: 500,
              textDecoration: "none",
            }}
          >
            Descargar CSV
          </a>

          <a
            href="/api/reports?format=markdown"
            style={{
              backgroundColor: "transparent",
              color: "var(--text-primary)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "0.5rem 0.9rem",
              fontSize: "0.8125rem",
              fontWeight: 500,
              textDecoration: "none",
            }}
          >
            Descargar Markdown
          </a>
        </div>
      </div>

      {feedback ? (
        <div
          style={{
            padding: "0.65rem 0.9rem",
            borderRadius: "var(--radius-sm)",
            fontSize: "0.8125rem",
            backgroundColor: isError
              ? "rgba(239, 68, 68, 0.1)"
              : "rgba(16, 185, 129, 0.1)",
            color: isError ? "#ef4444" : "var(--text-primary)",
            border: `1px solid ${isError ? "rgba(239, 68, 68, 0.3)" : "rgba(16, 185, 129, 0.3)"}`,
          }}
        >
          {feedback}
        </div>
      ) : null}
    </div>
  );
}
