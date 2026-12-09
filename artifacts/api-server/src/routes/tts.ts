/**
 * POST /api/tts/stream
 *
 * Streams ElevenLabs audio sentence-by-sentence so playback can start
 * within ~500ms of the response arriving, instead of waiting for the full
 * text to be synthesised.
 *
 * Request  JSON  { text: string, voiceId?: string }
 * Response       audio/mpeg chunked stream
 *
 * Auth: x-api-key / Bearer, same as all other Winston routes.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import express from "express";
import { authenticate } from "../auth/middleware.js";
import { normalizeTtsText } from "../lib/ttsNormalize.js";
import { logger } from "../lib/logger.js";
import { getProfile } from "../onboarding/onboardingManager.js";

const router: IRouter = Router();

// ── Duplicate-request guard ───────────────────────────────────────────────────
// Keyed by userName+voiceId+text hash → timestamp of the first request seen for
// that exact (user, voice, text) tuple. See the rejection check below for why
// this exists. Stale entries are simply overwritten/ignored once they age past
// the window — no explicit cleanup needed for a map this small and short-lived.
const _recentTtsRequests = new Map<string, number>();
const TTS_DUPLICATE_WINDOW_MS = 4000;

function hashTtsText(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h.toString(36);
}

// ── Sentence splitter ─────────────────────────────────────────────────────────

/**
 * Split text into speakable chunks, aligned to sentence boundaries.
 *
 * Confirmed live this was the direct cause of two separate reports — flat,
 * same-sounding cadence with no natural pauses, and audio that sounds
 * "muddled" or "compressed" at points. The old 80-220 char target meant
 * almost every sentence (sometimes every 2-3 short ones) became its OWN
 * independent ElevenLabs synthesis call, each with zero knowledge of what
 * came before or after it — the model can't produce natural cross-sentence
 * pacing/pauses for text it never sees as connected, and every one of those
 * call boundaries is a point where two independently-encoded MP3 streams
 * get raw-concatenated together (see the route below), which is exactly
 * where a seam/artifact would show up. A real Morning Run Down (several
 * thousand characters) was hitting 20-30+ of these seams.
 *
 * Raised to a ~1800 char target — large enough to cover several sentences
 * of real paragraph context per call (natural prosody needs that context,
 * not just grammatically complete chunks) and cut the seam count by an
 * order of magnitude, while staying comfortably under ElevenLabs' per-
 * request text limit and still starting playback quickly (this is the
 * streaming endpoint — audio for a ~1800 char chunk still starts arriving
 * well before the whole chunk finishes synthesizing).
 */
function splitIntoSentences(text: string): string[] {
  const CHUNK_TARGET_CHARS = 1800;
  // Split on sentence-ending punctuation followed by whitespace
  const parts = text.split(/(?<=[.!?])\s+/);
  const chunks: string[] = [];
  let current = "";

  for (const part of parts) {
    current = current ? `${current} ${part}` : part;
    if (current.length >= CHUNK_TARGET_CHARS) {
      const trimmed = current.trim();
      if (trimmed) chunks.push(trimmed);
      current = "";
    }
  }

  const remaining = current.trim();
  if (remaining) chunks.push(remaining);

  return chunks;
}

// ── Route ─────────────────────────────────────────────────────────────────────

router.post(
  "/tts/stream",
  express.json({ limit: "512kb" }),
  async (req: Request, res: Response) => {
    const userName = await authenticate(req, res);
    if (!userName) return;

    const { text, voiceId: bodyVoiceId } = req.body as {
      text?: string;
      voiceId?: string;
    };

    if (!text || typeof text !== "string" || text.trim().length === 0) {
      res.status(400).json({ error: "text is required" });
      return;
    }

    const EL_API_KEY = (
      process.env.EL_API_KEY ??
      process.env.ELEVENLABS_API_KEY ??
      process.env.elevenlabs_api_key ??
      ""
    ).trim();

    // Resolve voice priority: body override → user profile → env default
    // A voiceId in the request body always wins (lets the app switch between
    // Rosie and M.A.C.C. voices without touching the user's saved preference).
    const envVoiceId = (process.env.EL_VOICE_ID?.trim() || process.env.ELEVENLABS_VOICE_ID?.trim() || "");
    const explicitVoiceId = (bodyVoiceId ?? "").trim();
    let voiceId = explicitVoiceId || envVoiceId;
    if (!explicitVoiceId) {
      try {
        const profile = await getProfile(userName);
        if (profile) {
          const persona = profile.companionPersona ?? "rosie";
          const personaVoiceId = persona === "macc" ? profile.maccVoiceId : profile.rosieVoiceId;
          voiceId = personaVoiceId ?? profile.voiceId ?? voiceId;
        }
      } catch {
        // Non-fatal — continue with env voice
      }
    }

    if (!EL_API_KEY || !voiceId) {
      logger.error(
        { hasApiKey: !!EL_API_KEY, hasVoiceId: !!voiceId },
        "[TTS/stream] MISCONFIGURED — ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID not set in environment"
      );
      res.status(503).json({
        error: "TTS not configured",
        missing: [...(!EL_API_KEY ? ["ELEVENLABS_API_KEY"] : []), ...(!voiceId ? ["ELEVENLABS_VOICE_ID"] : [])],
      });
      return;
    }

    const normalized = normalizeTtsText(text.trim());
    const sentences = splitIntoSentences(normalized);

    if (sentences.length === 0) {
      res.status(400).json({ error: "No speakable content" });
      return;
    }

    // Duplicate-request guard — confirmed live on 2026-08-09: the client fired
    // two /tts/stream requests for the identical Morning Run Down text and
    // voice within ~100ms of each other, producing two independent ElevenLabs
    // audio streams that played back simultaneously ("two voices" reading the
    // same briefing at once). The trigger is client-side and out of reach
    // here, so this closes the symptom at the one place that can: if the same
    // user's identical (text, voice) pair comes in again within a few seconds,
    // reject the repeat instead of opening a second overlapping audio stream.
    const dupKey = `${userName}:${voiceId}:${hashTtsText(normalized)}`;
    const now = Date.now();
    const lastStartedAt = _recentTtsRequests.get(dupKey);
    if (lastStartedAt !== undefined && now - lastStartedAt < TTS_DUPLICATE_WINDOW_MS) {
      logger.warn(
        { userName, voiceId, msSinceFirst: now - lastStartedAt },
        "[TTS/stream] Duplicate request for identical text+voice within window — rejecting to prevent overlapping playback"
      );
      res.status(409).json({ error: "duplicate_request" });
      return;
    }
    _recentTtsRequests.set(dupKey, now);

    logger.info(
      { userName, sentences: sentences.length, chars: normalized.length, voiceId },
      "[TTS/stream] Starting sentence-level stream"
    );

    let headersSent = false;
    let bytesWritten = 0;
    let lastElError = "";

    try {
      for (const sentence of sentences) {
        if (res.writableEnded) break;

        const ttsRes = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`,
          {
            method: "POST",
            headers: {
              "xi-api-key": EL_API_KEY,
              "Content-Type": "application/json",
              Accept: "audio/mpeg",
            },
            body: JSON.stringify({
              text: sentence,
              model_id: "eleven_turbo_v2_5",
              voice_settings: { stability: 0.5, similarity_boost: 0.75 },
            }),
          }
        );

        if (!ttsRes.ok || !ttsRes.body) {
          const errText = await ttsRes.text().catch(() => "");
          lastElError = errText;
          logger.error(
            { status: ttsRes.status, errText, voiceId, sentence: sentence.slice(0, 60) },
            "[TTS/stream] ElevenLabs error — skipping sentence"
          );
          continue;
        }

        // Delay sending headers until we know ElevenLabs succeeded
        if (!headersSent) {
          res.setHeader("Content-Type", "audio/mpeg");
          res.setHeader("Transfer-Encoding", "chunked");
          res.setHeader("X-Accel-Buffering", "no");
          res.setHeader("Cache-Control", "no-cache");
          headersSent = true;
        }

        const reader = ttsRes.body.getReader();
        while (!res.writableEnded) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
          bytesWritten += value.byteLength;
        }

        logger.info(
          { sentence: sentence.slice(0, 60), bytesWritten },
          "[TTS/stream] Sentence streamed"
        );
      }
    } catch (err) {
      logger.error({ err }, "[TTS/stream] Fatal streaming error");
    }

    if (!headersSent) {
      // Every ElevenLabs call failed — return a real error instead of 0 bytes
      logger.error(
        { voiceId, apiKeyPresent: !!EL_API_KEY, lastElError },
        "[TTS/stream] All sentences failed — returning 502"
      );
      res.status(502).json({
        error: "TTS upstream failed — ElevenLabs rejected all requests",
        detail: lastElError.slice(0, 300),
        voiceId,
      });
      return;
    }

    if (!res.writableEnded) res.end();

    logger.info({ bytesWritten, sentences: sentences.length }, "[TTS/stream] Stream complete");
  }
);

// ── GET /api/tts/diagnose — returns ElevenLabs connectivity info as JSON ──────
// No auth required so it can be called from curl without a session.
router.get("/tts/diagnose", async (_req, res) => {
  const EL_API_KEY = (
    process.env.EL_API_KEY ??
    process.env.ELEVENLABS_API_KEY ??
    process.env.elevenlabs_api_key ??
    ""
  ).trim();

  const envVoiceId = (
    process.env.EL_VOICE_ID?.trim() ||
    process.env.ELEVENLABS_VOICE_ID?.trim() ||
    ""
  );

  const maskedKey = EL_API_KEY.length > 8
    ? `${EL_API_KEY.slice(0, 4)}...${EL_API_KEY.slice(-4)}`
    : EL_API_KEY ? "[set-but-short]" : "[MISSING]";

  if (!EL_API_KEY || !envVoiceId) {
    res.json({
      ok: false,
      reason: "missing_env",
      EL_API_KEY: maskedKey,
      ELEVENLABS_VOICE_ID: envVoiceId || "[MISSING]",
    });
    return;
  }

  try {
    const testRes = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${envVoiceId}/stream`,
      {
        method: "POST",
        headers: {
          "xi-api-key": EL_API_KEY,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text: "Test",
          model_id: "eleven_turbo_v2_5",
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
      }
    );

    const status = testRes.status;
    if (testRes.ok) {
      const buf = await testRes.arrayBuffer();
      res.json({
        ok: true,
        elevenlabs_status: status,
        audio_bytes: buf.byteLength,
        EL_API_KEY: maskedKey,
        ELEVENLABS_VOICE_ID: envVoiceId,
      });
    } else {
      const errText = await testRes.text().catch(() => "");
      res.json({
        ok: false,
        reason: "elevenlabs_error",
        elevenlabs_status: status,
        elevenlabs_body: errText.slice(0, 500),
        EL_API_KEY: maskedKey,
        ELEVENLABS_VOICE_ID: envVoiceId,
      });
    }
  } catch (err) {
    res.json({
      ok: false,
      reason: "network_error",
      error: String(err),
      EL_API_KEY: maskedKey,
      ELEVENLABS_VOICE_ID: envVoiceId,
    });
  }
});

export default router;
