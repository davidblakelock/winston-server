import { query } from "../db.js";

function ctDateKey(tz = "UTC"): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: tz });
}

// ── Startup migrations ─────────────────────────────────────────────────────────
// Idempotent — safe to run on every server start.

export async function runBriefingCacheMigrations(): Promise<void> {
  // Create the table if it doesn't exist (idempotent). preamble/suffix/
  // candidate_story_keys from the old pre-generation pipeline are deliberately
  // left out of fresh-deploy schema — an existing production table already
  // has them (untouched, not dropped) but nothing reads or writes them anymore.
  // UNIQUE constraint is a separate index to avoid exec_sql parse issues on Supabase.
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS morning_static_context (
        user_name             text NOT NULL,
        date_key              text NOT NULL,
        built_at              timestamptz NOT NULL DEFAULT NOW(),
        push_sent_at          timestamptz,
        briefing_text         text
      )
    `);
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS morning_static_context_pk
       ON morning_static_context (user_name, date_key)`
    );
    console.log("[BriefingCache] morning_static_context table ready");
  } catch (err) {
    console.warn("[BriefingCache] morning_static_context table creation warning:", err);
  }

  // Add columns that may be missing on older deployments (idempotent).
  try {
    await query(`ALTER TABLE morning_static_context ADD COLUMN IF NOT EXISTS push_sent_at timestamptz`);
    await query(`ALTER TABLE morning_static_context ADD COLUMN IF NOT EXISTS briefing_text text`);
    console.log("[BriefingCache] Startup migrations complete");
  } catch (err) {
    console.warn("[BriefingCache] Startup migration warning:", err);
  }
}

// ── Push-sent tracking — survives server restarts ──────────────────────────────

const _pushSentDone = new Map<string, string>(); // userName → dateKey

export function wasPushSentToday(userName: string): boolean {
  return _pushSentDone.get(userName) === ctDateKey();
}

/**
 * Atomically claim the morning push send slot for this user+day.
 * Returns true if THIS process should send the push, false if another process
 * (or a previous restart) already sent it.
 *
 * Uses INSERT ... ON CONFLICT DO UPDATE WHERE push_sent_at IS NULL — only one
 * process across an autoscale cluster can win the RETURNING row.
 */
export async function claimMorningPushSlot(userName: string): Promise<boolean> {
  const dateKey = ctDateKey();

  // Fast path: in-memory already set (single-process restarts won't re-send)
  if (wasPushSentToday(userName)) return false;

  try {
    // Atomic claim: the UPDATE only fires when push_sent_at is still NULL.
    // RETURNING returns a row only if we actually inserted or updated —
    // so exactly one process wins across the autoscale cluster.
    const { rows } = await query<{ user_name: string }>(
      `INSERT INTO morning_static_context (user_name, date_key, push_sent_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_name, date_key) DO UPDATE
         SET push_sent_at = NOW()
       WHERE morning_static_context.push_sent_at IS NULL
       RETURNING user_name`,
      [userName, dateKey]
    );
    if (rows.length > 0) {
      _pushSentDone.set(userName, dateKey);
      return true; // We won the claim
    }
    // Another process already claimed it
    _pushSentDone.set(userName, dateKey);
    return false;
  } catch {
    // Table not yet created — fall back to non-atomic in-memory only.
    // Will be correct for single-process deployments; multi-process may double-send
    // until the table is created on next restart.
    if (!wasPushSentToday(userName)) {
      _pushSentDone.set(userName, dateKey);
      return true;
    }
    return false;
  }
}

/**
 * Release a previously claimed morning push slot so the scheduler can retry.
 * Called when the push send fails (network error, TLS drop, etc.) so the next
 * scheduler tick will attempt to send again instead of silently giving up.
 */
export async function releaseMorningPushSlot(userName: string): Promise<void> {
  const dateKey = ctDateKey();
  _pushSentDone.delete(userName);
  try {
    await query(
      `UPDATE morning_static_context
          SET push_sent_at = NULL
        WHERE user_name = $1 AND date_key = $2`,
      [userName, dateKey]
    );
  } catch {
    // Best-effort — if DB update fails the in-memory flag is already cleared
    // so the next tick will try again (may double-send on multi-process, acceptable)
  }
}

/**
 * Restores today's push-sent state from the DB into the in-memory cache, so a
 * server restart doesn't cause a duplicate morning push. This used to be the
 * only thing read from morning_static_context — the preamble/suffix/
 * briefing_text columns were dead weight from the old pre-generation pipeline.
 * briefing_text has since been repurposed (see saveBriefingText/
 * getRecentBriefingTexts below) to hold the last few days' actual generated
 * brief text, so generateDailyBrief() can tell Claude what it already covered
 * and avoid repeating the same story/joke — not a content cache to read
 * instead of generating fresh, just repetition context.
 */
export async function loadStaticContextFromDb(userName: string): Promise<boolean> {
  const today = ctDateKey();
  try {
    const res = await query<{ push_sent_at: string | null }>(
      `SELECT push_sent_at FROM morning_static_context
        WHERE user_name = $1 AND date_key = $2
        LIMIT 1`,
      [userName, today]
    );
    const row = res.rows[0];
    if (!row?.push_sent_at) return false;

    const sentDate = new Date(row.push_sent_at).toLocaleDateString("en-CA", { timeZone: "UTC" });
    if (sentDate === today) {
      _pushSentDone.set(userName, today);
      console.log(`[BriefingCache] Push already sent today for ${userName} — restored from DB`);
      return true;
    }
    return false;
  } catch (err) {
    console.warn("[BriefingCache] Could not load push-sent state from DB:", err);
    return false;
  }
}

/**
 * Persists today's generated brief text so tomorrow's (and the next day's)
 * generation can see what was already covered. Best-effort — a failure here
 * should never block the briefing actually being returned to the user.
 */
export async function saveBriefingText(userName: string, text: string): Promise<void> {
  const dateKey = ctDateKey();
  try {
    await query(
      `INSERT INTO morning_static_context (user_name, date_key, briefing_text)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_name, date_key) DO UPDATE
         SET briefing_text = EXCLUDED.briefing_text`,
      [userName, dateKey, text]
    );
  } catch (err) {
    console.warn("[BriefingCache] Could not save briefing text:", err);
  }
}

/**
 * Returns today's already-generated briefing text, if the scheduler
 * pregenerated one ahead of wake time — lets the on-demand morning_rundown
 * handler serve it instantly instead of running a fresh ~60s Claude +
 * web_search generation inside the user's own request. Null if nothing has
 * been pregenerated yet today (caller falls back to live generation).
 */
export async function getTodaysCachedBriefing(userName: string): Promise<string | null> {
  const today = ctDateKey();
  try {
    const { rows } = await query<{ briefing_text: string | null }>(
      `SELECT briefing_text FROM morning_static_context
        WHERE user_name = $1 AND date_key = $2
        LIMIT 1`,
      [userName, today]
    );
    return rows[0]?.briefing_text ?? null;
  } catch (err) {
    console.warn("[BriefingCache] Could not load today's cached briefing:", err);
    return null;
  }
}

/**
 * Returns the last N days' briefing text (most recent first, strictly before
 * today so a same-day retry doesn't see itself). Used purely so Claude can
 * avoid repeating the same weird/funny story, joke, or news angle two days
 * running — not read back to the user directly.
 */
export async function getRecentBriefingTexts(userName: string, days = 2): Promise<string[]> {
  const today = ctDateKey();
  try {
    const { rows } = await query<{ briefing_text: string | null }>(
      `SELECT briefing_text FROM morning_static_context
        WHERE user_name = $1
          AND date_key < $2
          AND date_key >= (CURRENT_DATE - ($3 || ' days')::interval)::text
          AND briefing_text IS NOT NULL
        ORDER BY date_key DESC`,
      [userName, today, String(days)]
    );
    return rows.map((r) => r.briefing_text).filter((t): t is string => !!t);
  } catch (err) {
    console.warn("[BriefingCache] Could not load recent briefing text:", err);
    return [];
  }
}

/**
 * Returns just the Daily Discovery header line from each of the last N days'
 * briefings (most recent first), extracted server-side rather than left for
 * Claude to find inside a wall of full-day prose. Confirmed live this
 * mattered: getRecentBriefingTexts's existing 4-day full-text window
 * technically DID contain the exact same pick ("The Big Combo" (1955)) both
 * times it was recommended, four days apart, and Claude still repeated it
 * verbatim — the instruction to check RECENT BRIEFINGS existed, but finding
 * one specific line inside four separate full days of prose and comparing it
 * against a fifth draft in progress is a much easier thing to miss than a
 * short, explicit list of exactly what's being asked for here. Separately,
 * confirmed live the picks clustered on one category (film noir) for most of
 * three weeks with only two interruptions — far beyond what any single
 * day-to-day "don't repeat yesterday" check could ever catch, which is why
 * this pulls a much wider window (14 days) than the general recap text does.
 */
export async function getRecentDailyDiscoveryPicks(userName: string, days = 14): Promise<string[]> {
  const today = ctDateKey();
  try {
    const { rows } = await query<{ date_key: string; briefing_text: string | null }>(
      `SELECT date_key, briefing_text FROM morning_static_context
        WHERE user_name = $1
          AND date_key < $2
          AND date_key >= (CURRENT_DATE - ($3 || ' days')::interval)::text
          AND briefing_text IS NOT NULL
        ORDER BY date_key DESC`,
      [userName, today, String(days)]
    );
    const picks: string[] = [];
    for (const row of rows) {
      const text = row.briefing_text;
      if (!text) continue;
      // Matches the "📚 Daily Discovery\n\n**title**" shape the prompt
      // itself instructs Claude to produce — tolerant of the header's emoji
      // varying (only "Daily Discovery" itself is fixed) and of the title
      // line being bold or plain.
      const match = text.match(/Daily Discovery\s*\n+\*{0,2}([^\n*]+)\*{0,2}/i);
      if (match) picks.push(`${row.date_key}: ${match[1].trim()}`);
    }
    return picks;
  } catch (err) {
    console.warn("[BriefingCache] Could not load recent Daily Discovery picks:", err);
    return [];
  }
}
