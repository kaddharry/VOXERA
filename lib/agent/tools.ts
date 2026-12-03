import { checkAvailability, createBooking, cancelBooking, modifyBooking } from "../db/reservations";
import { logSessionEvent, makeEvent } from "../logging/session-logger";
import { supabase as supabaseService } from "../db/supabase";
import { getTenantIdForUser } from "../db/agents";
import { getPatientById } from "../db/patients";
import { getProviderById, listProvidersForTenant } from "../db/providers";
import { isProviderId, matchProviderRef } from "./provider-ref";
import {
  AppointmentConflictError,
  bookAppointment,
  cancelAppointment,
  confirmAppointment,
  getAppointmentByIdUnscoped,
  rescheduleAppointment,
} from "../db/appointments";
import { computeDaySlots, parseStartsAt, dateKeyInZone, formatSlotLabel, DEFAULT_CLINIC_TIMEZONE } from "../calendar/availability";
import { cancelAppointmentReminders, scheduleAppointmentReminders, triggerWaitlistBackfill } from "../scheduler/appointment-reminders";
import { decideBooking, gatherBookingEvidence, isSeverity, SEVERITIES } from "./triage";
import { setAppointmentSeverity } from "../db/appointments";
import { raiseCallAlert } from "../db/alerts";
import { holdBooking, holdsForSession, heldRangesForProvider, getHold, moveHold, releaseHold, type HeldBooking } from "./deferred-bookings";
import { recordAdherenceAndCheck } from "./adherence";
import { ADHERENCE_STATUSES } from "../db/medications";
import { dispatchMCPTool, getMCPToolsForAgent } from "../mcp/client";
import { dispatchCustomTool, getCustomToolsForAgent } from "../tools/custom";

export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** The original, hardcoded restaurant-demo tools — unchanged, still the
 * default for the legacy/demo call path (see getToolsForAgent below). */
export const RESERVATION_TOOLS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description: "Check if a specific date and time slot is available for booking.",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date in YYYY-MM-DD format" },
          time: { type: "string", description: "Time in HH:MM format (24-hour)" },
        },
        required: ["date", "time"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_booking",
      description: "Create a new reservation for a customer.",
      parameters: {
        type: "object",
        properties: {
          userId: { type: "string" },
          date: { type: "string", description: "YYYY-MM-DD" },
          time: { type: "string", description: "HH:MM" },
          partySize: { type: "number" },
          customerEmail: { type: "string", description: "Customer email address for notifications" },
          customerName: { type: "string", description: "Customer full name" },
          customerPhone: { type: "string", description: "Customer contact phone number" },
        },
        required: ["userId", "date", "time", "partySize", "customerEmail"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "modify_booking",
      description: "Modify an existing reservation date, time, party size, or contact details.",
      parameters: {
        type: "object",
        properties: {
          bookingId: { type: "string", description: "The ID of the reservation to modify (e.g. BKG-XXXXXX)" },
          newDate: { type: "string", description: "New date in YYYY-MM-DD format" },
          newTime: { type: "string", description: "New time in HH:MM format" },
          newPartySize: { type: "number", description: "New party size/guests count" },
          customerName: { type: "string", description: "Updated customer name" },
          customerEmail: { type: "string", description: "Updated customer email" },
          customerPhone: { type: "string", description: "Updated customer phone" },
        },
        required: ["bookingId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_booking",
      description: "Cancel an existing reservation by ID.",
      parameters: {
        type: "object",
        properties: {
          bookingId: { type: "string", description: "The ID of the reservation to cancel" },
        },
        required: ["bookingId"],
      },
    },
  },
];

/** Clinical appointment tools (migration_v30.sql's `appointments` table) —
 * only reachable by an agent whose `enabledTools` allowlist names them
 * (see getToolsForAgent below and migration_v29.sql's header comment for
 * why this is an allowlist, not a global on/off switch). */
export const APPOINTMENT_TOOLS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "check_appointment_availability",
      description: "Check open appointment slots for a provider (doctor) on a given date.",
      parameters: {
        type: "object",
        properties: {
          providerId: { type: "string", description: "The provider's id" },
          date: { type: "string", description: "YYYY-MM-DD" },
          timezone: { type: "string", description: "IANA timezone. Defaults to Asia/Kolkata (the clinic's timezone) — usually omit." },
        },
        required: ["providerId", "date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description:
        "Book a new appointment for the caller (already-identified patient) with a provider. Appointments are booked by the assistant " +
        "ONLY when the caller's situation is genuinely serious (worsening or severe symptoms, an emergency, a flagged concern). " +
        "You must rate the severity from what the caller actually said; the system checks it against the call and may decline a routine request.",
      parameters: {
        type: "object",
        properties: {
          providerId: { type: "string" },
          startsAt: { type: "string", description: "ISO 8601 datetime, e.g. 2026-03-05T14:30:00+05:30" },
          durationMinutes: { type: "number", description: "Appointment length in minutes, e.g. 30" },
          visitType: { type: "string", description: "consultation | follow_up | procedure | telehealth | other" },
          severity: { type: "string", description: "routine (no clinical need) | moderate (mild symptom) | serious (severe or worsening symptom, needs a doctor soon) | emergency" },
          clinicalReason: { type: "string", description: "One sentence quoting what the caller said that justifies the severity" },
          notes: { type: "string" },
        },
        required: ["providerId", "startsAt", "durationMinutes", "severity", "clinicalReason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reschedule_appointment",
      description: "Move an existing appointment to a new date/time.",
      parameters: {
        type: "object",
        properties: {
          appointmentId: { type: "string" },
          newStartsAt: { type: "string", description: "ISO 8601 datetime" },
          newDurationMinutes: { type: "number" },
        },
        required: ["appointmentId", "newStartsAt", "newDurationMinutes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_appointment",
      description: "Cancel an existing appointment.",
      parameters: {
        type: "object",
        properties: {
          appointmentId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["appointmentId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "confirm_appointment",
      description: "Mark an appointment as confirmed — use when the patient says they'll be there.",
      parameters: {
        type: "object",
        properties: {
          appointmentId: { type: "string" },
        },
        required: ["appointmentId"],
      },
    },
  },
];

/** Care-plan tools: what the patient says about their medicines (lib/agent/care-plan.ts lists the ids). */
export const CARE_TOOLS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "record_medication_adherence",
      description:
        "Record what the patient just told you about ONE prescribed medicine: taken as prescribed, partly taken, missed, or unknown if they didn't say. " +
        "Use the medicine id from the CARE PLAN. Call it right after they answer; never guess an answer they didn't give.",
      parameters: {
        type: "object",
        properties: {
          medicationId: { type: "string", description: "The id=... of the medicine in the CARE PLAN" },
          status: { type: "string", description: "taken | partial | missed | unknown" },
          note: { type: "string", description: "Short reason if the patient gave one (e.g. 'felt nauseous')" },
        },
        required: ["medicationId", "status"],
      },
    },
  },
];
export const CARE_TOOL_NAMES = new Set(CARE_TOOLS.map((t) => t.function.name));

/** The legacy demo path's unconditional tool set — unchanged behavior. */
export const TOOLS: ToolDef[] = RESERVATION_TOOLS;

/** Filters the combined tool catalog down to a specific agent's allowlist
 * (agents."enabledTools", migration_v29.sql). Returns [] for an agent with
 * no tools enabled — generateReply (lib/agent/llm.ts) treats an empty tool
 * list the same as tools being off entirely. This is the fix for the bug
 * documented at lib/agent/orchestrator.ts's `useTools` call sites: every
 * custom Agent Builder agent used to get either all of RESERVATION_TOOLS or
 * nothing, decided by a single global flag — now each agent gets exactly
 * the tools a hospital admin opted it into, nothing implied by which call
 * path it's on. */
export function getToolsForAgent(enabledTools: string[] | undefined | null): ToolDef[] {
  if (!enabledTools || enabledTools.length === 0) return [];
  const catalog = [...RESERVATION_TOOLS, ...APPOINTMENT_TOOLS, ...CARE_TOOLS];
  return catalog.filter((t) => enabledTools.includes(t.function.name));
}

export async function getToolsForAgentWithMCP(enabledTools: string[] | undefined | null, clientId: string): Promise<ToolDef[]> {
  if (!enabledTools?.length) return [];
  const staticTools = getToolsForAgent(enabledTools);
  const remoteTools = await getMCPToolsForAgent(clientId, enabledTools).catch((err) => {
    console.warn("[tools] MCP tools unavailable for this turn:", err);
    return [];
  });
  const customTools = await getCustomToolsForAgent(enabledTools, clientId).catch((err) => {
    console.warn("[tools] Custom tools unavailable for this turn:", err);
    return [];
  });
  return [...staticTools, ...remoteTools, ...customTools].slice(0, 32);
}

export interface ToolCallContext {
  clientId: string;
  sessionId?: string;
  userId?: string;
  /** Roster patient (lib/db/patients.ts) already identified for this call —
   * set for outbound calls placed from the Patients page. When absent (a
   * real inbound call), appointment tools resolve the patient from
   * `callerNumber` instead, and refuse to act if that lookup is ambiguous. */
  patientId?: string;
  /** The caller's phone number, as captured by the telephony layer
   * (lib/telephony/stream-handler.ts). Used only to verify patient identity
   * before an appointment tool writes anything — never trusted blindly. */
  callerNumber?: string;
}

/** Resolves which patient an appointment tool is acting on, verifying
 * identity before anything gets written. Never guesses: an inbound call
 * from a number matching zero or more-than-one patient record is refused
 * rather than silently picked, since a wrong guess here means booking
 * (or worse, cancelling) a stranger's appointment. */
async function resolveVerifiedPatient(
  context: ToolCallContext,
): Promise<{ ok: true; patientId: string; doNotContact: boolean } | { ok: false; error: string }> {
  if (context.patientId) {
    const patient = await getPatientById(supabaseService, context.patientId);
    if (!patient) return { ok: false, error: "The patient on this call could not be found." };
    return { ok: true, patientId: patient.id, doNotContact: patient.doNotContact };
  }
  if (!context.callerNumber) {
    return { ok: false, error: "Could not verify the caller's identity — please have them call the front desk directly." };
  }
  const { data, error } = await supabaseService
    .from("patients")
    .select('id, "doNotContact"')
    .eq("clientId", context.clientId)
    .eq("phone", context.callerNumber);
  if (error || !data || data.length !== 1) {
    return { ok: false, error: "Could not verify the caller's identity — please have them call the front desk directly." };
  }
  return { ok: true, patientId: data[0].id, doNotContact: data[0].doNotContact };
}

/** Verifies `startsAt` is a real open slot for the provider (working hours +
 * existing bookings, clinic timezone). On failure returns nearby open slots so
 * the agent can offer alternatives instead of guessing. */
async function checkProviderSlot(
  providerId: string,
  startsAt: Date,
  /** This call's own holds don't block it; every other call's do. */
  sessionId?: string,
): Promise<{ ok: true; providerName: string } | { ok: false; error: string; alternatives: { start: string; label: string }[] }> {
  const provider = await getProviderById(supabaseService, providerId);
  if (!provider) return { ok: false, error: "Unknown provider.", alternatives: [] };
  const dateKey = dateKeyInZone(startsAt);
  const dayStart = new Date(`${dateKey}T00:00:00Z`);
  const { data: existingRows } = await supabaseService
    .from("appointments")
    .select("starts_at, ends_at, status")
    .eq("provider_id", providerId)
    .lt("starts_at", new Date(dayStart.getTime() + 48 * 3600_000).toISOString())
    .gt("ends_at", new Date(dayStart.getTime() - 24 * 3600_000).toISOString());
  const slots = computeDaySlots({
    dateKey,
    timezone: DEFAULT_CLINIC_TIMEZONE,
    slotMinutes: provider.default_slot_minutes,
    workingHours: provider.working_hours as any,
    existingRanges: [
      ...(existingRows ?? [])
        .filter((r: any) => r.status !== "cancelled" && r.status !== "no_show")
        .map((r: any) => ({ startsAt: r.starts_at, endsAt: r.ends_at })),
      ...heldRangesForProvider(providerId, sessionId),
    ],
  });
  const target = slots.find((sl) => new Date(sl.start).getTime() === startsAt.getTime());
  if (target?.available) return { ok: true, providerName: provider.name };
  const now = Date.now();
  const alternatives = slots
    .filter((sl) => sl.available && new Date(sl.start).getTime() > now)
    .sort((a, b) => Math.abs(new Date(a.start).getTime() - startsAt.getTime()) - Math.abs(new Date(b.start).getTime() - startsAt.getTime()))
    .slice(0, 4)
    .map((sl) => ({ start: sl.start, label: formatSlotLabel(sl.start) }));
  return {
    ok: false,
    error: target
      ? "That slot is already taken."
      : `That time isn't on ${provider.name}'s schedule (slots are every ${provider.default_slot_minutes} minutes within working hours).`,
    alternatives,
  };
}

/** Writes an appointment that passed the identity, severity and slot checks. Idempotent: if this patient already
 * holds exactly this slot, that appointment is returned. Used straight away off-call, and at call end for a slot
 * held during a live call (lib/agent/deferred-bookings.ts) — there a conflict (someone took the slot in the
 * meantime) becomes an urgent staff callback instead of a retry, since the patient was told it was booked. */
export async function commitHeldBooking(
  h: Omit<HeldBooking, "holdId" | "heldAt" | "status">,
  opts: { onConflict?: "throw" | "alert" } = {},
): Promise<any> {
  const findExisting = async () => {
    const { data } = await supabaseService
      .from("appointments")
      .select("*")
      .eq("provider_id", h.providerId)
      .eq("patient_id", h.patientId)
      .eq("starts_at", new Date(h.startsAt).toISOString())
      .not("status", "in", "(cancelled,no_show)")
      .limit(1);
    return data?.[0];
  };
  const existing = await findExisting();
  if (existing) return existing;
  let appointment: any;
  try {
    appointment = await bookAppointment(supabaseService, {
      tenantId: h.tenantId,
      clientId: h.clientId,
      providerId: h.providerId,
      patientId: h.patientId,
      startsAt: new Date(h.startsAt).toISOString(),
      endsAt: new Date(h.endsAt).toISOString(),
      visitType: h.visitType as any,
      notes: h.notes,
      bookedVia: "ai_call",
      bookedBySessionId: h.sessionId || null,
    });
  } catch (err) {
    if (!(err instanceof AppointmentConflictError) || opts.onConflict !== "alert") throw err;
    const raced = await findExisting();
    if (raced) return raced;
    console.error(`[tools] held slot was taken before the call ended (${h.providerName}, ${h.startsAt})`);
    if (h.sessionId) {
      await raiseCallAlert(supabaseService, {
        clientId: h.clientId,
        patientId: h.patientId,
        sessionId: h.sessionId,
        kind: "Booking could not be saved",
        detail: `The patient was told they are booked with ${h.providerName} on ${formatSlotLabel(h.startsAt)}, but that slot was taken before the call ended. Please call them to arrange another time.`,
        priority: "high",
      }).catch((e) => console.error("[tools] raiseCallAlert failed:", e));
    }
    return undefined;
  }
  await setAppointmentSeverity(supabaseService, appointment.id, {
    severity: h.severity as any,
    reason: h.severityReason,
    priorityScore: h.priorityScore,
  });
  await scheduleAppointmentReminders(supabaseService, appointment, h.tenantId).catch((err) =>
    console.error("[tools] scheduleAppointmentReminders failed:", err),
  );
  return appointment;
}

/** Appointment tools that take a providerId. */
const PROVIDER_TOOLS = new Set(["check_appointment_availability", "book_appointment"]);

/**
 * Turns the model's providerId into the clinic's real one when it wrote a name instead ("dr_rohan_mehta"), see
 * lib/agent/provider-ref.ts. Returns an error result for the model (with the real ids) when no single doctor fits.
 */
async function resolveProviderArg(args: Record<string, any>, clientId: string): Promise<string | null> {
  const ref = String(args.providerId ?? "").trim();
  if (isProviderId(ref)) return null;
  const tenantId = await getTenantIdForUser(supabaseService, clientId).catch(() => null);
  const providers = tenantId ? await listProvidersForTenant(supabaseService, tenantId, { status: "active" }).catch(() => []) : [];
  const match = matchProviderRef(ref, providers);
  if (match) {
    console.log(`[Tools] providerId "${ref}" → ${match.name} (${match.id})`);
    args.providerId = match.id;
    return null;
  }
  return JSON.stringify({
    error: `"${ref}" is not a providerId. Call the tool again with one of these exact providerId values.`,
    providers: providers.map((p) => ({ providerId: p.id, name: p.name })),
  });
}

export async function dispatchToolCall(name: string, args: Record<string, any>, context: ToolCallContext): Promise<string> {
  const { clientId, sessionId, userId } = context;
  const loggedArguments = name.startsWith("mcp_") ? { redacted: true, keys: Object.keys(args).slice(0, 30) } : args;
  try {
    let result: string;
    const providerError = PROVIDER_TOOLS.has(name) ? await resolveProviderArg(args, clientId) : null;
    if (providerError) return providerError;
    switch (name) {
      case "check_availability": {
        const isAvail = await checkAvailability(args.date, args.time, clientId);
        result = JSON.stringify({ available: isAvail });
        break;
      }
      
      case "create_booking": {
        const booking = await createBooking({
          userId: args.userId,
          clientId: clientId,
          date: args.date,
          time: args.time,
          partySize: args.partySize,
          customerEmail: args.customerEmail,
          customerName: args.customerName,
          customerPhone: args.customerPhone,
        });

        // Log calendar and email outcomes as session events if context is present
        if (sessionId && userId) {
          await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "calendar_sync", {
            bookingId: booking.id,
            status: "synced",
            eventId: booking.calendarEventId || "MOCK",
          }));
          await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "email_dispatch", {
            bookingId: booking.id,
            email: booking.customerEmail,
            status: "sent",
          }));
        }

        result = JSON.stringify({ success: true, booking });
        break;
      }

      case "modify_booking": {
        const booking = await modifyBooking(
          args.bookingId,
          {
            date: args.newDate,
            time: args.newTime,
            partySize: args.newPartySize,
            customerName: args.customerName,
            customerEmail: args.customerEmail,
            customerPhone: args.customerPhone,
          },
          clientId
        );

        if (sessionId && userId) {
          await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "calendar_sync", {
            bookingId: booking.id,
            status: "updated",
            eventId: booking.calendarEventId || "MOCK",
          }));
          if (booking.customerEmail) {
            await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "email_dispatch", {
              bookingId: booking.id,
              email: booking.customerEmail,
              status: "sent_update",
            }));
          }
        }

        result = JSON.stringify({ success: true, booking });
        break;
      }

      case "cancel_booking": {
        const success = await cancelBooking(args.bookingId, clientId);

        if (success && sessionId && userId) {
          await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "calendar_sync", {
            bookingId: args.bookingId,
            status: "deleted",
          }));
          await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "email_dispatch", {
            bookingId: args.bookingId,
            status: "sent_cancellation",
          }));
        }

        result = JSON.stringify({ success });
        break;
      }

      case "check_appointment_availability": {
        const provider = await getProviderById(supabaseService, args.providerId);
        if (!provider) {
          result = JSON.stringify({ error: "Unknown provider." });
          break;
        }
        const timezone = args.timezone || DEFAULT_CLINIC_TIMEZONE;
        const dayStart = new Date(`${args.date}T00:00:00Z`);
        const { data: existingRows } = await supabaseService
          .from("appointments")
          .select("starts_at, ends_at, status, patient_id")
          .eq("provider_id", args.providerId)
          .lt("starts_at", new Date(dayStart.getTime() + 48 * 3600_000).toISOString())
          .gt("ends_at", new Date(dayStart.getTime() - 24 * 3600_000).toISOString());
        // Slots this same patient already holds: after a booking the slot disappears from the open list,
        // and the model used to read that as "not available" and tell the patient their own slot was gone.
        const mine = (existingRows ?? [])
          .filter((r: any) => context.patientId && r.patient_id === context.patientId && r.status !== "cancelled" && r.status !== "no_show")
          .map((r: any) => ({ start: r.starts_at, label: formatSlotLabel(r.starts_at, timezone) }));
        if (sessionId) {
          for (const h of holdsForSession(sessionId)) {
            if (h.providerId === args.providerId && dateKeyInZone(new Date(h.startsAt)) === args.date) mine.push({ start: h.startsAt, label: formatSlotLabel(h.startsAt, timezone) });
          }
        }
        const slots = computeDaySlots({
          dateKey: args.date,
          timezone,
          slotMinutes: provider.default_slot_minutes,
          workingHours: provider.working_hours as any,
          existingRanges: [
            ...(existingRows ?? [])
              .filter((r: any) => r.status !== "cancelled" && r.status !== "no_show")
              .map((r: any) => ({ startsAt: r.starts_at, endsAt: r.ends_at })),
            // Slots held on live calls (this one included) aren't open either.
            ...heldRangesForProvider(args.providerId),
          ],
        });
        const nowMs = Date.now();
        const allOpen = slots.filter((s) => s.available && new Date(s.start).getTime() > nowMs);
        // The model offers two or three; listing every slot of the day cost ~1.5k tokens per call and pushed
        // requests over the per-minute token limit. Eight evenly spread slots are plenty.
        const MAX_SLOTS = 8;
        const open = allOpen.length <= MAX_SLOTS ? allOpen : Array.from({ length: MAX_SLOTS }, (_, i) => allOpen[Math.round((i * (allOpen.length - 1)) / (MAX_SLOTS - 1))]);
        result = JSON.stringify({
          provider: provider.name,
          date: args.date,
          timezone,
          slots: open.map((s) => ({ start: s.start, label: formatSlotLabel(s.start, timezone) })),
          ...(allOpen.length > MAX_SLOTS ? { moreSlotsAvailable: true } : {}),
          ...(mine.length ? { alreadyBookedForThisPatient: mine, hint: "These are already booked for this patient — confirm them, never say they are unavailable." } : {}),
          note: open.length === 0 ? "No open slots that day — offer another date." : "Offer 2-3 of these; use the exact start value when booking.",
        });
        break;
      }

      case "book_appointment": {
        const verified = await resolveVerifiedPatient(context);
        if (!verified.ok) {
          result = JSON.stringify({ error: verified.error });
          break;
        }
        if (verified.doNotContact) {
          result = JSON.stringify({ error: "This patient has asked not to be contacted — a booking can't be made on this call." });
          break;
        }
        const tenantId = await getTenantIdForUser(supabaseService, clientId);
        if (!tenantId) {
          result = JSON.stringify({ error: "Could not resolve the hospital's account — please try again later." });
          break;
        }
        const startsAt = parseStartsAt(args.startsAt);
        if (!startsAt) {
          result = JSON.stringify({ error: "startsAt must be an ISO 8601 datetime like 2026-11-24T11:00:00+05:30." });
          break;
        }
        if (startsAt.getTime() < Date.now()) {
          result = JSON.stringify({ error: "That time has already passed — ask the patient for a later time." });
          break;
        }
        const durationMinutes = Number(args.durationMinutes) > 0 ? Number(args.durationMinutes) : 30;
        const endsAt = new Date(startsAt.getTime() + durationMinutes * 60_000);
        // Idempotent: if this patient already holds exactly this slot (the model re-called the tool, or the first
        // call succeeded but the reply was lost), report success instead of "slot taken" against their own booking.
        {
          const { data: dup } = await supabaseService
            .from("appointments")
            .select("id, starts_at")
            .eq("provider_id", args.providerId)
            .eq("patient_id", verified.patientId)
            .eq("starts_at", startsAt.toISOString())
            .not("status", "in", "(cancelled,no_show)")
            .limit(1);
          if (dup && dup.length > 0) {
            const prov = await getProviderById(supabaseService, args.providerId);
            result = JSON.stringify({
              success: true,
              alreadyBooked: true,
              appointmentId: dup[0].id,
              provider: prov?.name,
              when: formatSlotLabel(dup[0].starts_at),
              message: "This appointment is booked. Confirm doctor, day and time to the patient now. Do not call more tools.",
            });
            break;
          }
        }
        // Severity gate: the assistant books only when the call genuinely supports it. A routine request is
        // declined and handed to staff as a low-priority callback; the model is told exactly what to say.
        const claimedSeverity = isSeverity(args.severity) ? args.severity : null;
        const evidence = await gatherBookingEvidence(supabaseService, { clientId, patientId: verified.patientId, sessionId });
        const decision = decideBooking({ claimed: claimedSeverity, evidence });
        if (sessionId && userId) {
          await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "triage_decision", {
            claimed: claimedSeverity,
            severity: decision.severity,
            allowed: decision.allow,
            priorityScore: decision.priorityScore,
            reasons: decision.reasons,
          })).catch(() => undefined);
        }
        if (!decision.allow) {
          if (sessionId) {
            await raiseCallAlert(supabaseService, {
              clientId,
              patientId: verified.patientId,
              sessionId,
              kind: "Appointment requested (routine)",
              detail: `${String(args.clinicalReason ?? "No clinical reason given").slice(0, 160)} — not booked by the assistant; please arrange if needed`,
              priority: "low",
            });
          }
          result = JSON.stringify({ success: false, declined: true, severity: decision.severity, error: decision.refusal });
          break;
        }
        // Real-time slot check against the provider's working hours and existing
        // bookings, so a free-hand time can't land outside the schedule.
        const slotCheck = await checkProviderSlot(args.providerId, startsAt, sessionId);
        if (!slotCheck.ok) {
          result = JSON.stringify({ error: slotCheck.error, availableSlots: slotCheck.alternatives });
          break;
        }
        const held: Omit<HeldBooking, "holdId" | "heldAt" | "status"> = {
          sessionId: sessionId ?? "",
          clientId,
          tenantId,
          providerId: args.providerId,
          providerName: slotCheck.providerName,
          patientId: verified.patientId,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          visitType: args.visitType,
          notes: args.notes,
          severity: decision.severity,
          severityReason: [String(args.clinicalReason ?? "").slice(0, 200), ...decision.reasons].filter(Boolean).join(" · ").slice(0, 500),
          priorityScore: decision.priorityScore,
        };
        // On a live call: hold the slot and confirm now; the appointment is written when the call ends
        // (lib/agent/deferred-bookings.ts), so the conversation never stalls on the database write.
        if (sessionId) {
          const hold = await holdBooking(held);
          result = JSON.stringify({
            success: true,
            appointmentId: hold.holdId,
            provider: slotCheck.providerName,
            when: formatSlotLabel(hold.startsAt),
            message: "Booked: the slot is reserved for this patient and saved to the calendar automatically. Tell the patient the doctor, day and time now in one short sentence. Do not call more tools.",
          });
          break;
        }
        try {
          const appointment = await commitHeldBooking(held);
          result = JSON.stringify({
            success: true,
            appointmentId: appointment.id,
            provider: slotCheck.providerName,
            when: formatSlotLabel(appointment.starts_at),
            message: "Booked and confirmed in the system. Tell the patient the doctor, day and time now. Do not call more tools.",
            appointment,
          });
        } catch (err) {
          const alts = err instanceof AppointmentConflictError ? await (async () => { const r = await checkProviderSlot(args.providerId, startsAt); return r.ok ? undefined : r.alternatives; })() : undefined;
          result = JSON.stringify({ error: err instanceof AppointmentConflictError ? err.message : "Failed to book the appointment.", availableSlots: alts });
        }
        break;
      }

      case "reschedule_appointment": {
        const verified = await resolveVerifiedPatient(context);
        if (!verified.ok) {
          result = JSON.stringify({ error: verified.error });
          break;
        }
        const heldR = getHold(String(args.appointmentId ?? ""));
        if (heldR) {
          if (heldR.status !== "held" || heldR.patientId !== verified.patientId || heldR.sessionId !== sessionId) {
            result = JSON.stringify({ error: "Could not find that appointment for this caller." });
            break;
          }
          const newStart = parseStartsAt(args.newStartsAt);
          if (!newStart || newStart.getTime() < Date.now()) {
            result = JSON.stringify({ error: "newStartsAt must be a valid future ISO 8601 datetime." });
            break;
          }
          const minutes = Number(args.newDurationMinutes) > 0 ? Number(args.newDurationMinutes) : 30;
          const check = await checkProviderSlot(heldR.providerId, newStart, sessionId);
          if (!check.ok) {
            result = JSON.stringify({ error: check.error, availableSlots: check.alternatives });
            break;
          }
          const moved = await moveHold(heldR.holdId, newStart.toISOString(), new Date(newStart.getTime() + minutes * 60_000).toISOString());
          result = JSON.stringify({ success: !!moved, appointmentId: heldR.holdId, provider: heldR.providerName, when: formatSlotLabel(newStart.toISOString()), message: "Moved. Tell the patient the new day and time in one short sentence." });
          break;
        }
        const appointment = await getAppointmentByIdUnscoped(supabaseService, args.appointmentId);
        if (!appointment || appointment.patient_id !== verified.patientId) {
          result = JSON.stringify({ error: "Could not find that appointment for this caller." });
          break;
        }
        const newStartsAt = parseStartsAt(args.newStartsAt);
        if (!newStartsAt || newStartsAt.getTime() < Date.now()) {
          result = JSON.stringify({ error: "newStartsAt must be a valid future ISO 8601 datetime." });
          break;
        }
        const newEndsAt = new Date(newStartsAt.getTime() + (Number(args.newDurationMinutes) > 0 ? Number(args.newDurationMinutes) : 30) * 60_000);
        const reslot = await checkProviderSlot(appointment.provider_id, newStartsAt);
        if (!reslot.ok) {
          result = JSON.stringify({ error: reslot.error, availableSlots: reslot.alternatives });
          break;
        }
        try {
          const updated = await rescheduleAppointment(supabaseService, args.appointmentId, clientId, newStartsAt.toISOString(), newEndsAt.toISOString());
          if (updated) {
            await cancelAppointmentReminders(supabaseService, appointment);
            await scheduleAppointmentReminders(supabaseService, updated, updated.tenant_id).catch((err) =>
              console.error("[tools] scheduleAppointmentReminders failed:", err),
            );
          }
          result = JSON.stringify({ success: true, appointment: updated });
        } catch (err) {
          result = JSON.stringify({ error: err instanceof AppointmentConflictError ? err.message : "Failed to reschedule the appointment." });
        }
        break;
      }

      case "cancel_appointment": {
        const verified = await resolveVerifiedPatient(context);
        if (!verified.ok) {
          result = JSON.stringify({ error: verified.error });
          break;
        }
        const heldC = getHold(String(args.appointmentId ?? ""));
        if (heldC) {
          const ok = heldC.patientId === verified.patientId && heldC.sessionId === sessionId && !!(await releaseHold(heldC.holdId));
          result = ok ? JSON.stringify({ success: true, message: "Cancelled." }) : JSON.stringify({ error: "Could not find that appointment for this caller." });
          break;
        }
        const appointment = await getAppointmentByIdUnscoped(supabaseService, args.appointmentId);
        if (!appointment || appointment.patient_id !== verified.patientId) {
          result = JSON.stringify({ error: "Could not find that appointment for this caller." });
          break;
        }
        const cancelled = await cancelAppointment(supabaseService, args.appointmentId, clientId, args.reason);
        if (cancelled) {
          await cancelAppointmentReminders(supabaseService, cancelled);
          await triggerWaitlistBackfill(supabaseService, {
            tenantId: cancelled.tenant_id,
            clientId: cancelled.client_id,
            providerId: cancelled.provider_id,
          }).catch((err) => console.error("[tools] triggerWaitlistBackfill failed:", err));
        }
        result = JSON.stringify({ success: !!cancelled, appointment: cancelled });
        break;
      }

      case "record_medication_adherence": {
        const verified = await resolveVerifiedPatient(context);
        if (!verified.ok) {
          result = JSON.stringify({ error: verified.error });
          break;
        }
        const status = String(args.status ?? "").toLowerCase();
        if (!(ADHERENCE_STATUSES as readonly string[]).includes(status)) {
          result = JSON.stringify({ error: "status must be taken, partial, missed or unknown." });
          break;
        }
        const saved = await recordAdherenceAndCheck(supabaseService, {
          clientId,
          patientId: verified.patientId,
          medicationId: String(args.medicationId ?? ""),
          status: status as (typeof ADHERENCE_STATUSES)[number],
          note: typeof args.note === "string" ? args.note : null,
          sessionId: sessionId ?? null,
          source: "call",
        });
        result = saved
          ? JSON.stringify({ success: true, recorded: status, note: saved.atRisk ? "Often missed — ask kindly what gets in the way. The doctor has been flagged." : undefined })
          : JSON.stringify({ error: "That medicine isn't on this patient's list." });
        break;
      }

      case "confirm_appointment": {
        const verified = await resolveVerifiedPatient(context);
        if (!verified.ok) {
          result = JSON.stringify({ error: verified.error });
          break;
        }
        const appointment = await getAppointmentByIdUnscoped(supabaseService, args.appointmentId);
        if (!appointment || appointment.patient_id !== verified.patientId) {
          result = JSON.stringify({ error: "Could not find that appointment for this caller." });
          break;
        }
        const confirmed = await confirmAppointment(supabaseService, args.appointmentId, clientId);
        result = JSON.stringify({ success: !!confirmed, appointment: confirmed });
        break;
      }

      default:
        if (name.startsWith("mcp_")) {
          result = await dispatchMCPTool(name, args, clientId);
          break;
        }
        if (name.startsWith("custom_")) {
          result = await dispatchCustomTool(name, args, clientId);
          break;
        }
        throw new Error(`Unknown tool: ${name}`);
    }

    if (sessionId && userId) {
      await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "tool_invocation", {
        tool: name,
        arguments: loggedArguments,
        success: true,
      }));
    }

    return result;
  } catch (err: any) {
    const errMsg = err.message || "Tool execution failed";
    if (sessionId && userId) {
      await logSessionEvent(makeEvent({ sessionId, userId, clientId }, "tool_invocation", {
        tool: name,
        arguments: loggedArguments,
        success: false,
        error: errMsg,
      }));
    }
    return JSON.stringify({ error: errMsg });
  }
}
