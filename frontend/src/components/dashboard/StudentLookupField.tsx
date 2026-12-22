"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useDebouncedValue } from "@/lib/useDebouncedValue";

type StudentLookupFieldProps = {
  value: string;
  onChange: (studentId: string) => void;
  placeholder: string;
  isAr: boolean;
  inputClassName?: string;
  inputStyle?: CSSProperties;
  required?: boolean;
};

export function StudentLookupField({ value, onChange, placeholder, isAr, inputClassName, inputStyle, required = false }: StudentLookupFieldProps) {
  const [search, setSearch] = useState("");
  const [selectedLabel, setSelectedLabel] = useState("");
  const [open, setOpen] = useState(false);
  const query = useDebouncedValue(search.trim(), 200);

  useEffect(() => {
    if (!value) setSelectedLabel("");
  }, [value]);

  const { data: students = [], isFetching } = useQuery({
    queryKey: ["student-lookup", query],
    queryFn: async () => (await api.get("/students", { params: { page: 1, limit: 20, q: query } })).data.data,
    enabled: open && query.length >= 2,
    staleTime: 60_000,
  });

  return (
    <div style={{ position: "relative", width: "100%" }}>
      <input
        type="search"
        required={required}
        className={inputClassName}
        style={inputStyle}
        value={value ? selectedLabel : search}
        placeholder={placeholder}
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(event) => {
          const nextSearch = event.target.value;
          setSearch(nextSearch);
          setSelectedLabel("");
          setOpen(true);
          if (value) onChange("");
        }}
      />
      {open && !value && query.length >= 2 && (
        <div style={{ position: "absolute", insetInline: 0, top: "calc(100% + 4px)", zIndex: 30, maxHeight: 220, overflowY: "auto", border: "1px solid var(--glass-border)", borderRadius: 10, background: "var(--glass-bg)", boxShadow: "0 12px 28px rgba(0,0,0,.16)" }}>
          {isFetching ? (
            <div style={{ padding: 12, color: "var(--glass-text-secondary)" }}>{isAr ? "جاري البحث..." : "Searching..."}</div>
          ) : students.length ? students.map((student: any) => {
            const label = student.user?.fullName || student.studentCode || student.id;
            return (
              <button
                key={student.id}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onChange(student.id);
                  setSelectedLabel(label);
                  setSearch("");
                  setOpen(false);
                }}
                style={{ display: "block", width: "100%", padding: "10px 12px", border: 0, borderBottom: "1px solid var(--glass-border)", background: "transparent", color: "var(--glass-text-primary)", textAlign: isAr ? "right" : "left", cursor: "pointer" }}
              >
                {label}{student.studentCode ? ` · ${student.studentCode}` : ""}
              </button>
            );
          }) : (
            <div style={{ padding: 12, color: "var(--glass-text-secondary)" }}>{isAr ? "لا توجد نتائج" : "No students found"}</div>
          )}
        </div>
      )}
      {!value && search.trim().length > 0 && search.trim().length < 2 && (
        <small style={{ display: "block", marginTop: 4, color: "var(--glass-text-secondary)" }}>
          {isAr ? "اكتب حرفين على الأقل للبحث" : "Type at least two characters to search"}
        </small>
      )}
    </div>
  );
}
