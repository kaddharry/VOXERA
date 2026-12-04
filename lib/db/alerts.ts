import type { SupabaseClient } from "@supabase/supabase-js";

/** Shared DB access for alerts (migration_v18.sql) — the human-review /
 * "Needs Attention" queue entity (spec §16.10). */

export interface AlertRecord {
  id: string;
  clientId: string;
  patientId: string | null;
  followUpTaskId: string | null;
  callId: string | null;
  sessionId: string | null;
  reason: string;
  priority: "low" | "normal" | "high";
  status: "open" | "resolved";
  createdAt: number;
  resolvedAt: number | null;
  resolutionNotes: string | null;
}

const ALERT_COLUMNS =
  'id, "clientId", "patientId", "followUpTaskId", "callId", "sessionId", reason, priority, status, "createdAt", "resolvedAt", "resolutionNotes"';

/**
 * What makes two alerts "the same problem": the same patient (or, for a
 * caller we couldn't identify, any unknown caller) and the same kind of
 * reason. The quoted words, attempt counts and "(last result: ...)" tail
 * differ from call to call but don't change what staff need to do, so they
 * are left out of the key.
 */
export function alertDuplicateKey(alert: Pick<AlertRecord, "patientId" | "reason">): string {
  const reason = alert.reason
    .split(" · ")[0]
    .replace(/["“”][^"“”]*["“”]/g, "")
    .replace(/\(last result:.*$/i, "")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 80);
  return `${alert.patientId ?? "unknown"}|${reason}`;
}

export type GroupedAlert<T extends AlertRecord = AlertRecord> = T & {
  /** How many open alerts this one row stands for (1 = no repeats). */
  duplicateCount: number;
  /** Ids of every alert in the group, newest first, including this one. */
  duplicateIds: string[];
  /** When the problem was first flagged. */
  firstSeenAt: number;
};

/**
 * Collapses repeats into one row per problem: the newest alert is shown,
 * with the highest priority any repeat had, a count, and when it started.
 * Resolved alerts are kept as they are (they are history, not a queue).
 * Expects newest-first input, as listAlerts returns.
 */
export function groupDuplicateAlerts<T extends AlertRecord>(alerts: T[]): GroupedAlert<T>[] {
  const groups = new Map<string, GroupedAlert<T>>();
  const out: GroupedAlert<T>[] = [];
  for (const alert of alerts) {
    if (alert.status !== "open") {
      out.push({ ...alert, duplicateCount: 1, duplicateIds: [alert.id], firstSeenAt: alert.createdAt });
      continue;
    }
    const key = alertDuplicateKey(alert);
    const group = groups.get(key);
    if (!group) {
      const row = { ...alert, duplicateCount: 1, duplicateIds: [alert.id], firstSeenAt: alert.createdAt };
      groups.set(key, row);
      out.push(row);
      continue;
    }
    group.duplicateCount += 1;
    group.duplicateIds.push(alert.id);
    group.firstSeenAt = Math.min(group.firstSeenAt, alert.createdAt);
    if (PRIORITY_RANK[alert.priority] > PRIORITY_RANK[group.priority]) group.priority = alert.priority;
  }
  return out;
}

/** An open alert for this patient that is already about the same problem, if any. */
async function findOpenDuplicate(
  db: SupabaseClient,
  clientId: string,
  patientId: string | null,
  reason: string,
): Promise<{ id: string; priority: AlertRecord["priority"] } | null> {
  if (!patientId) return null;
  const { data } = await db
    .from("alerts")
    .select("id, reason, priority, \"patientId\"")
    .eq("clientId", clientId)
    .eq("patientId", patientId)
    .eq("status", "open")
    .order("createdAt", { ascending: false })
    .limit(50);
  const key = alertDuplicateKey({ patientId, reason });
  const match = (data ?? []).find((row) => alertDuplicateKey(row as Pick<AlertRecord, "patientId" | "reason">) === key);
  return match ? { id: match.id as string, priority: match.priority as AlertRecord["priority"] } : null;
}

/**
 * Raises a follow-up (scheduler) alert, or refreshes the patient's open one
 * about the same problem instead of adding another row. Before, every day a
 * follow-up ran out of attempts added a new "All 2 attempts ... were used"
 * alert for the same patient.
 */
export async function raiseFollowUpAlert(
  db: SupabaseClient,
  input: { id: string; clientId: string; patientId: string; followUpTaskId: string; callId: string | null; sessionId: string | null; reason: string; priority: AlertRecord["priority"] },
): Promise<void> {
  const duplicate = await findOpenDuplicate(db, input.clientId, input.patientId, input.reason);
  if (duplicate) {
    const priority = PRIORITY_RANK[input.priority] > PRIORITY_RANK[duplicate.priority] ? input.priority : duplicate.priority;
    const { error } = await db
      .from("alerts")
      .update({ reason: input.reason, priority, followUpTaskId: input.followUpTaskId, callId: input.callId, sessionId: input.sessionId, createdAt: Date.now() })
      .eq("id", duplicate.id);
    if (error) console.error("[lib/db/alerts] raiseFollowUpAlert update failed:", error.message);
    return;
  }
  const { error } = await db.from("alerts").insert({ ...input, createdAt: Date.now() });
  if (error) console.error("[lib/db/alerts] raiseFollowUpAlert insert failed:", error.message);
}

export async function listAlerts(
  db: SupabaseClient,
  clientId: string,
  status: "open" | "resolved" | "all" = "open",
  patientId?: string,
): Promise<AlertRecord[]> {
  let query = db.from("alerts").select(ALERT_COLUMNS).eq("clientId", clientId);
  if (status !== "all") query = query.eq("status", status);
  if (patientId) query = query.eq("patientId", patientId);
  const { data, error } = await query.order("createdAt", { ascending: false });
  if (error || !data) return [];
  return data as unknown as AlertRecord[];
}

const PRIORITY_RANK = { low: 0, normal: 1, high: 2 } as const;
/** One write at a time per call, so two alerts from the same turn can't both insert. */
const callAlertQueue = new Map<string, Promise<void>>();

/**
 * ONE alert per call. Before, a single distressed turn wrote two rows (the
 * policy escalation and the emotion classifier's "Caller sounded pain"), and a
 * frustrated caller added a new row every turn. Now the first problem in a call
 * creates the alert; later ones update the same row: a new kind of problem is
 * added to the reason, and the priority only ever goes up. If staff already
 * resolved it and something new happens later in the same call, it re-opens.
 *
 * `kind` is the short headline ("Caller in pain", "Escalation (human)") used to
 * tell a repeat from a new problem.
 */
export function raiseCallAlert(
  db: SupabaseClient,
  input: { clientId: string; patientId: string | null; sessionId: string; kind: string; detail: string; priority: AlertRecord["priority"] },
): Promise<void> {
  const prev = callAlertQueue.get(input.sessionId) ?? Promise.resolve();
  const next = prev.then(() => writeCallAlert(db, input)).catch((err) => {
    console.error("[lib/db/alerts] raiseCallAlert failed:", err instanceof Error ? err.message : err);
  });
  callAlertQueue.set(input.sessionId, next);
  void next.finally(() => {
    if (callAlertQueue.get(input.sessionId) === next) callAlertQueue.delete(input.sessionId);
  });
  return next;
}

export function mergeAlertReason(existing: string, kind: string, detail: string): string {
  if (existing.includes(kind)) return existing;
  const merged = `${existing} · ${kind}: ${detail}`;
  return merged.length > 600 ? `${merged.slice(0, 597)}...` : merged;
}

async function writeCallAlert(
  db: SupabaseClient,
  input: { clientId: string; patientId: string | null; sessionId: string; kind: string; detail: string; priority: AlertRecord["priority"] },
): Promise<void> {
  const id = `alert_call_${input.sessionId}`;
  const { data: existing } = await db.from("alerts").select("reason, priority, status").eq("id", id).maybeSingle();
  if (!existing) {
    // Same problem already open for this patient from an earlier call: bring
    // that alert up to date instead of adding a second one.
    const duplicate = await findOpenDuplicate(db, input.clientId, input.patientId, `${input.kind}: ${input.detail}`);
    if (duplicate) {
      const priority = PRIORITY_RANK[input.priority] > PRIORITY_RANK[duplicate.priority] ? input.priority : duplicate.priority;
      const { error } = await db
        .from("alerts")
        .update({ reason: `${input.kind}: ${input.detail}`, priority, sessionId: input.sessionId, createdAt: Date.now() })
        .eq("id", duplicate.id);
      if (error) console.error("[lib/db/alerts] raiseCallAlert duplicate update failed:", error.message);
      return;
    }
    const { error } = await db.from("alerts").insert({
      id,
      clientId: input.clientId,
      patientId: input.patientId,
      sessionId: input.sessionId,
      reason: `${input.kind}: ${input.detail}`,
      priority: input.priority,
      createdAt: Date.now(),
    });
    if (error) console.error("[lib/db/alerts] raiseCallAlert insert failed:", error.message);
    return;
  }
  const oldPriority = existing.priority as AlertRecord["priority"];
  const priority = PRIORITY_RANK[input.priority] > PRIORITY_RANK[oldPriority] ? input.priority : oldPriority;
  const reason = mergeAlertReason(existing.reason as string, input.kind, input.detail);
  const isNew = reason !== existing.reason || priority !== oldPriority;
  if (!isNew) return; // same problem again in the same call: nothing to change
  const reopen = existing.status === "resolved";
  const { error } = await db
    .from("alerts")
    .update({ reason, priority, ...(reopen ? { status: "open", resolvedAt: null } : {}) })
    .eq("id", id);
  if (error) console.error("[lib/db/alerts] raiseCallAlert update failed:", error.message);
}

export async function resolveAlert(
  db: SupabaseClient,
  alertId: string,
  clientId: string,
  resolutionNotes?: string,
): Promise<AlertRecord | null> {
  const resolvedAt = Date.now();
  const { data, error } = await db
    .from("alerts")
    .update({ status: "resolved", resolvedAt, resolutionNotes: resolutionNotes ?? null })
    .eq("id", alertId)
    .eq("clientId", clientId)
    .select(ALERT_COLUMNS)
    .single();
  if (error || !data) return null;
  const resolved = data as unknown as AlertRecord;
  // Reviewing a problem clears every open repeat of it, since the list
  // shows them as one row.
  let others = db.from("alerts").select("id, reason, \"patientId\"").eq("clientId", clientId).eq("status", "open");
  others = resolved.patientId ? others.eq("patientId", resolved.patientId) : others.is("patientId", null);
  const { data: open } = await others;
  const key = alertDuplicateKey(resolved);
  const repeatIds = (open ?? [])
    .filter((row) => alertDuplicateKey(row as Pick<AlertRecord, "patientId" | "reason">) === key)
    .map((row) => row.id as string);
  if (repeatIds.length) {
    const { error: groupError } = await db
      .from("alerts")
      .update({ status: "resolved", resolvedAt, resolutionNotes: resolutionNotes ?? null })
      .in("id", repeatIds)
      .eq("clientId", clientId);
    if (groupError) console.error("[lib/db/alerts] resolving repeats failed:", groupError.message);
  }
  return resolved;
}
