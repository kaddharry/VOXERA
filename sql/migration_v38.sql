-- Migration v38: choose the calling engine per phone number.
--   NULL      = follow the global CALL_ENGINE setting
--   'custom'  = Twilio Media Stream pipeline (lib/telephony/stream-handler.ts)
--   'livekit' = LiveKit Agents worker over a Twilio SIP trunk (lib/livekit/)
ALTER TABLE public.phone_numbers ADD COLUMN IF NOT EXISTS "callEngine" TEXT
    CHECK ("callEngine" IN ('custom', 'livekit'));
