import { enqueueJob, runJobNow, type BackgroundJob } from "../jobs/background-jobs";
import { waitForActions } from "./background-actions";

/**
 * Deferred bookings: check during the call, write after it.
 *
 * Writing an appointment (atomic RPC, severity, reminders) used to happen inside the turn, and the caller sat in
 * silence while it ran — "book me for tomorrow 9 pm" got no answer at all. Now book_appointment does only the
 * fast part on the call: identity, the severity gate and the live slot check. If all pass, the slot is HELD here,
 * the agent says it is done straight away, and the real write happens when the call ends.
 *
 * Every hold is also saved as a durable background job ("deferred_booking") due a little later, so a crash or a
 * call whose end we never see still gets its booking written by the cron. The call-end hook simply runs those
 * same jobs straight away. The commit is idempotent (an existing identical appointment counts as done).
 */

export const DEFERRED_BOOKING_JOB = "deferred_booking";
/** Backup: if the call-end hook never runs, the cron books it after this. */
const BACKUP_DELAY_MS = 20 * 60_000;
/** A hold nobody committed is forgotten after this (the durable job still has it). */
const HOLD_TTL_MS = 3 * 3600_000;

export interface HeldBooking {
  holdId: string;
  sessionId: string;
  clientId: string;
  tenantId: string;
  providerId: string;
  providerName: string;
  patientId: string;
  startsAt: string;
  endsAt: string;
  visitType?: string;
  notes?: string;
  severity: string;
  severityReason: string;
  priorityScore: number;
  heldAt: number;
  status: "held" | "released";
}

const holds = new Map<string, HeldBooking>();
let seq = 0;

export function deferredBookingJobKey(holdId: string): string {
  return `${DEFERRED_BOOKING_JOB}:${holdId}`;
}

function sweep(now = Date.now()) {
  for (const [id, h] of holds) if (now - h.heldAt > HOLD_TTL_MS) holds.delete(id);
}

function sameSlot(a: { providerId: string; startsAt: string }, providerId: string, startsAt: string) {
  return a.providerId === providerId && new Date(a.startsAt).getTime() === new Date(startsAt).getTime();
}

/** Time ranges held by OTHER calls for this provider, so two callers can't both be told the same slot is theirs.
 * They are treated exactly like existing appointments when computing open slots. */
export function heldRangesForProvider(providerId: string, exceptSessionId?: string): { startsAt: string; endsAt: string }[] {
  sweep();
  return [...holds.values()]
    .filter((h) => h.status === "held" && h.providerId === providerId && h.sessionId !== exceptSessionId)
    .map((h) => ({ startsAt: h.startsAt, endsAt: h.endsAt }));
}

export function holdsForSession(sessionId: string): HeldBooking[] {
  return [...holds.values()].filter((h) => h.sessionId === sessionId && h.status === "held");
}

export function getHold(holdId: string): HeldBooking | undefined {
  return holds.get(holdId);
}

/** Holds a slot for this call. Repeating the same request returns the same hold. */
export async function holdBooking(input: Omit<HeldBooking, "holdId" | "heldAt" | "status">): Promise<HeldBooking> {
  sweep();
  const existing = holdsForSession(input.sessionId).find((h) => h.patientId === input.patientId && sameSlot(h, input.providerId, input.startsAt));
  if (existing) return existing;
  const hold: HeldBooking = { ...input, holdId: `hold_${Date.now().toString(36)}${(++seq).toString(36)}`, heldAt: Date.now(), status: "held" };
  holds.set(hold.holdId, hold);
  await persist(hold);
  return hold;
}

/** Moves a held (not yet written) booking to a new time. */
export async function moveHold(holdId: string, startsAt: string, endsAt: string): Promise<HeldBooking | undefined> {
  const h = holds.get(holdId);
  if (!h || h.status !== "held") return undefined;
  h.startsAt = startsAt;
  h.endsAt = endsAt;
  await persist(h);
  return h;
}

/** Drops a held booking (the caller cancelled it before hanging up). */
export async function releaseHold(holdId: string): Promise<HeldBooking | undefined> {
  const h = holds.get(holdId);
  if (!h || h.status !== "held") return undefined;
  h.status = "released";
  await persist(h);
  return h;
}

/** Saves (or updates) the durable job for a hold; the payload is the source of truth for the commit. */
async function persist(h: HeldBooking): Promise<void> {
  const runAt = new Date(h.heldAt + BACKUP_DELAY_MS);
  const job = await enqueueJob(DEFERRED_BOOKING_JOB, deferredBookingJobKey(h.holdId), h as unknown as Record<string, unknown>, { runAt, upsertPayload: true }).catch((err) => {
    console.error("[DeferredBookings] could not save hold job:", err);
    return null;
  });
  if (!job) console.warn(`[DeferredBookings] hold ${h.holdId} is only in memory — it is still written at call end.`);
}

/** Job handler (call end and cron): writes the appointment held on the call. */
export async function runDeferredBookingJob(job: BackgroundJob): Promise<void> {
  const payload = job.payload as unknown as HeldBooking;
  // The in-memory copy is newer when the caller moved or cancelled it during the call.
  const hold = holds.get(payload.holdId) ?? payload;
  if (hold.status === "released") return;
  const { commitHeldBooking } = await import("./tools");
  await commitHeldBooking(hold, { onConflict: "alert" });
  holds.delete(hold.holdId);
}

/** Call-end hook: writes every booking held on this call. Never throws. */
export async function commitSessionBookings(sessionId: string): Promise<void> {
  const mine = [...holds.values()].filter((h) => h.sessionId === sessionId);
  for (const h of mine) {
    if (h.status === "released") {
      holds.delete(h.holdId);
      // Settle its backup job too, so the cron doesn't pick it up.
      await runJobNow(deferredBookingJobKey(h.holdId), async () => undefined).catch(() => undefined);
      continue;
    }
    try {
      let ran = false;
      await runJobNow(deferredBookingJobKey(h.holdId), async (job) => { ran = true; await runDeferredBookingJob(job); });
      // No durable job (enqueue failed, or it is already done elsewhere): fall back to writing it directly.
      if (!ran && holds.has(h.holdId)) {
        const { commitHeldBooking } = await import("./tools");
        await commitHeldBooking(h, { onConflict: "alert" });
        holds.delete(h.holdId);
      }
    } catch (err) {
      console.error(`[DeferredBookings] committing ${h.holdId} at call end failed (the cron retries it):`, err);
    }
  }
}

/** Call-end entry point for the call handlers: lets a booking that was still being checked at hang-up finish,
 * then writes everything held on the call. Never throws. */
export async function finishCallBookings(sessionId: string): Promise<void> {
  try {
    await waitForActions(sessionId);
    await commitSessionBookings(sessionId);
  } catch (err) {
    console.error("[DeferredBookings] finishing call bookings failed:", err);
  }
}

/** Test helper. */
export function _resetHolds(): void {
  holds.clear();
}
