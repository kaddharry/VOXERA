"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Dialog } from "../Dialog";
import { RISK_LEVELS, type RiskLevel } from "../../../lib/db/patients";
import { RiskBadge } from "./RiskBadge";

export function EditRiskDialog({
  patient,
  onClose,
  onSaved,
}: {
  patient: { id: string; name: string; phone?: string; condition: string | null; riskLevel: RiskLevel; primaryProviderId?: string | null } | null;
  onClose: () => void;
  onSaved: (patient: { id: string; phone: string; condition: string | null; riskLevel: RiskLevel; primaryProviderId: string | null }) => void;
}) {
  const [doctors, setDoctors] = useState<{ id: string; name: string; specialty: string | null }[]>([]);
  const [primaryProviderId, setPrimaryProviderId] = useState("");
  const [phone, setPhone] = useState("");
  const [condition, setCondition] = useState("");
  const [riskLevel, setRiskLevel] = useState<RiskLevel>("low");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-seed the form fields whenever a different patient is opened — the
  // dialog instance is shared across rows, so its own state would
  // otherwise leak the previous patient's edits into the next one.
  useEffect(() => {
    if (!patient) return;
    setPhone(patient.phone ?? "");
    setCondition(patient.condition ?? "");
    setRiskLevel(patient.riskLevel);
    setPrimaryProviderId(patient.primaryProviderId ?? "");
    setError(null);
  }, [patient]);

  useEffect(() => {
    if (!patient) return;
    fetch("/api/admin/providers?status=active")
      .then((r) => r.json())
      .then((d: { providers?: { id: string; name: string; specialty: string | null }[] }) => setDoctors(d.providers ?? []))
      .catch(() => {});
  }, [patient]);

  async function save() {
    if (!patient) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/patients/${patient.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // Only send the number when it changed, so an untouched old-format
          // number doesn't block saving the other fields.
          ...(patient.phone !== undefined && phone.trim() !== patient.phone ? { phone } : {}),
          condition: condition.trim() || null,
          riskLevel,
          primaryProviderId: primaryProviderId || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to save");
        return;
      }
      onSaved({ id: patient.id, phone: data.patient.phone, condition: data.patient.condition, riskLevel: data.patient.riskLevel, primaryProviderId: data.patient.primaryProviderId ?? null });
      onClose();
    } catch {
      setError("Failed to save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={!!patient}
      onClose={onClose}
      title={`Edit ${patient?.name ?? "patient"}`}
      subtitle="Phone number, condition, risk level & primary doctor"
      size="sm"
      footer={
        <>
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border-subtle)] text-[13px] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={save}
            disabled={saving}
            className="flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-[var(--color-accent-violet)] text-white text-[13px] font-semibold hover:brightness-110 disabled:opacity-40 transition-all"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {patient?.phone !== undefined && (
          <div>
            <label htmlFor="edit-patient-phone" className="text-[11px] font-mono uppercase tracking-widest text-[var(--color-text-muted)] mb-1.5 block">
              Phone number
            </label>
            <input
              id="edit-patient-phone"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+91 98765 43210"
              className="w-full bg-[var(--color-bg-surface)] border border-[var(--color-border-subtle)] rounded-lg px-3 py-2 text-[13px] font-mono text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent-violet)]/50"
            />
            <p className="mt-1 text-[11px] text-[var(--color-text-muted)]">The agent calls this number, and recognises the patient when they call from it.</p>
          </div>
        )}
        <div>
          <label className="text-[11px] font-mono uppercase tracking-widest text-[var(--color-text-muted)] mb-1.5 block">
            Condition
          </label>
          <input
            value={condition}
            onChange={(e) => setCondition(e.target.value)}
            placeholder="e.g. Post-Op Recovery, Type 2 Diabetes"
            className="w-full bg-[var(--color-bg-surface)] border border-[var(--color-border-subtle)] rounded-lg px-3 py-2 text-[13px] text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent-violet)]/50"
          />
        </div>
        <div>
          <label className="text-[11px] font-mono uppercase tracking-widest text-[var(--color-text-muted)] mb-1.5 block">
            Risk level
          </label>
          <div className="flex flex-wrap gap-2">
            {RISK_LEVELS.map((level) => (
              <button
                key={level}
                type="button"
                onClick={() => setRiskLevel(level)}
                className={`rounded-lg transition-all ${riskLevel === level ? "ring-2 ring-[var(--color-accent-violet)]" : "opacity-60 hover:opacity-100"}`}
              >
                <RiskBadge level={level} className="px-2.5 py-1" />
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="text-[11px] font-mono uppercase tracking-widest text-[var(--color-text-muted)] mb-1.5 block">
            Primary doctor
          </label>
          <select
            value={primaryProviderId}
            onChange={(e) => setPrimaryProviderId(e.target.value)}
            className="w-full bg-[var(--color-bg-surface)] border border-[var(--color-border-subtle)] rounded-lg px-3 py-2 text-[13px] text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent-violet)]/50"
          >
            <option value="">Not assigned</option>
            {doctors.map((d) => (
              <option key={d.id} value={d.id}>{d.name}{d.specialty ? ` — ${d.specialty}` : ""}</option>
            ))}
          </select>
        </div>
        {error && <p className="text-[12px] text-red-400">{error}</p>}
      </div>
    </Dialog>
  );
}
