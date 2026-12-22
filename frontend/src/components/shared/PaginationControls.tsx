"use client";

import type { CSSProperties } from "react";

type PaginationControlsProps = {
  page: number;
  limit: number;
  total: number;
  isAr: boolean;
  onPageChange: (page: number) => void;
};

export function PaginationControls({ page, limit, total, isAr, onPageChange }: PaginationControlsProps) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  if (totalPages <= 1) return null;

  const buttonStyle: CSSProperties = {
    border: "1px solid var(--glass-border)",
    borderRadius: 10,
    padding: "8px 14px",
    background: "var(--glass-bg)",
    color: "var(--glass-text-primary)",
    cursor: "pointer",
  };

  return (
    <nav aria-label={isAr ? "التنقل بين الصفحات" : "Pagination"} dir={isAr ? "rtl" : "ltr"}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 14, padding: "18px 12px", color: "var(--glass-text-secondary)" }}>
      <button type="button" style={{ ...buttonStyle, opacity: page <= 1 ? 0.5 : 1 }} disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
        {isAr ? "السابق" : "Previous"}
      </button>
      <span aria-live="polite">
        {isAr ? `صفحة ${page} من ${totalPages} · ${total} نتيجة` : `Page ${page} of ${totalPages} · ${total} results`}
      </span>
      <button type="button" style={{ ...buttonStyle, opacity: page >= totalPages ? 0.5 : 1 }} disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>
        {isAr ? "التالي" : "Next"}
      </button>
    </nav>
  );
}
