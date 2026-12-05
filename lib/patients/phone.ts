/**
 * Normalises a phone number typed by staff into the E.164 form Twilio uses
 * ("+919876543210"). Calls are placed to this number and incoming callers are
 * matched against it exactly, so spaces, dashes or a missing country code
 * would otherwise break both.
 *
 * Accepts "+91 98765 43210", "098765 43210", "9876543210" (an Indian mobile,
 * the clinics this runs for), "919876543210" or any "+<country><number>".
 * Returns null when it can't be a valid number.
 */
export function normalizePatientPhone(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const hasPlus = raw.startsWith("+");
  const digits = raw.replace(/[\s\-().]/g, "").replace(/^\+/, "");
  if (!/^\d+$/.test(digits)) return null;
  let e164: string;
  if (hasPlus) e164 = `+${digits}`;
  else if (/^[6-9]\d{9}$/.test(digits)) e164 = `+91${digits}`;
  else if (/^0[6-9]\d{9}$/.test(digits)) e164 = `+91${digits.slice(1)}`;
  else if (/^91[6-9]\d{9}$/.test(digits)) e164 = `+${digits}`;
  else return null;
  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}
