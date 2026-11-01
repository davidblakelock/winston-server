/**
 * Normalize text before sending to ElevenLabs TTS.
 * Converts abbreviations, symbols, and formats into fully speakable words.
 * All replacements run in order — more specific patterns come first.
 */
export function normalizeTtsText(text: string): string {
  let s = text;

  // ── Currency with magnitude words (billion/million/trillion) ─────────────
  // Must run BEFORE the plain-dollar rules below. Confirmed live: "$2.1
  // billion" was read back as "2 dollars billion" — the bare "$(\d[\d,]*)"
  // rule further down matches only the "$2" (a word boundary falls right
  // before the decimal point), splices in "dollars" immediately after it,
  // and leaves ".1 billion" dangling as literal trailing text: "2
  // dollars.1 billion". Same break on "$150 million" → "150 dollars
  // million" and "$1 trillion" → "1 dollars trillion" — the magnitude word
  // ends up stranded after "dollars" instead of before it. The Morning Run
  // Down's Markets and News sections cite monetary magnitudes in nearly
  // every briefing, so this fires constantly, not as an edge case.
  s = s.replace(/\$(\d[\d,]*(?:\.\d+)?)\s*(billion|million|trillion)\b/gi, (_, n, mag) =>
    `${n.replace(/,/g, "")} ${mag.toLowerCase()} dollars`
  );

  // ── Currency ───────────────────────────────────────────────────────────────
  // $1,250.00 → "1250 dollars"  (drop "and 00 cents" — sounds robotic)
  s = s.replace(/\$(\d[\d,]*)\.00\b/g, (_, d) => `${d.replace(/,/g, "")} dollars`);
  // $1,250.50 → "1250 dollars and 50 cents"
  s = s.replace(/\$(\d[\d,]*)\.(\d{2})\b/g, (_, d, c) =>
    `${d.replace(/,/g, "")} dollars and ${c} cents`
  );
  // $50 → "50 dollars"
  s = s.replace(/\$(\d[\d,]*)\b/g, (_, n) => `${n.replace(/,/g, "")} dollars`);

  // ── Temperature ───────────────────────────────────────────────────────────
  // 68°F / 68F → "68 degrees Fahrenheit"
  s = s.replace(/(\d+(?:\.\d+)?)\s*°?\s*F\b/g, "$1 degrees Fahrenheit");
  // 20°C / 20C → "20 degrees Celsius"
  s = s.replace(/(\d+(?:\.\d+)?)\s*°?\s*C\b/g, "$1 degrees Celsius");
  // Bare degree symbol: 72° → "72 degrees"
  s = s.replace(/(\d+(?:\.\d+)?)\s*°/g, "$1 degrees");

  // ── Percentages ───────────────────────────────────────────────────────────
  s = s.replace(/(\d+(?:\.\d+)?)\s*%/g, "$1 percent");

  // ── Time ─────────────────────────────────────────────────────────────────
  // More specific patterns FIRST to avoid double-applying.
  //
  // "6:00 AM" / "6:00 PM" → "6 AM" / "6 PM"
  //   Drop :00 entirely with an AM/PM marker — ElevenLabs reads "6 AM" as "six AM" naturally.
  s = s.replace(/\b(\d{1,2}):00\s*(AM|PM|am|pm)\b/g, "$1 $2");
  //
  // "6:00" (bare, no AM/PM) → "6 o'clock"
  //   Prevents ElevenLabs reading "6 00" as "six hundred".
  s = s.replace(/\b(\d{1,2}):00\b/g, "$1 o'clock");
  //
  // "10:30 AM" → "10 30 AM"   "10:30 PM" → "10 30 PM"
  s = s.replace(/\b(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)\b/g, "$1 $2 $3");
  //
  // "10:30" (bare) → "10 30"
  s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, "$1 $2");

  // ── Score-style number ranges ─────────────────────────────────────────────
  // "2–5" as a bare en-dash between two numbers is ambiguous for TTS — it can
  // come out sounding reversed even though the text is correct. The Morning
  // Run Down's sports section specifically formats scores with an en-dash
  // (never a hyphen — see SPORTS rule in briefingPregenerate.ts), so scoping
  // to that exact character avoids touching hyphenated numbers elsewhere
  // (phone numbers, "10-15 minutes", date ranges, etc.).
  s = s.replace(/\b(\d{1,3})–(\d{1,3})\b/g, "$1 to $2");

  // ── Address abbreviations ─────────────────────────────────────────────────
  // Order matters: more specific (e.g. "Blvd") before shorter ones ("Bl")
  // Trailing period optional; word boundary required to avoid false positives.

  // "Dr." before a name (Doctor context) vs "Dr" after a number/street (Drive)
  // Heuristic: if preceded by a digit → Drive; if preceded by a person title prefix → Doctor
  s = s.replace(/\b([A-Z][a-z]+)\s+Dr\.?\b(?=\s+[A-Z]|$|,)/g, "$1 Drive"); // "Oak Dr" → Drive
  s = s.replace(/\bDr\.?\s+([A-Z])/g, "Doctor $1");                          // "Dr. Smith" → Doctor

  s = s.replace(/\bBlvd\.?\b/g, "Boulevard");
  s = s.replace(/\bAve\.?\b/g, "Avenue");
  s = s.replace(/\bRd\.?\b/g, "Road");
  s = s.replace(/\bLn\.?\b/g, "Lane");
  s = s.replace(/\bCt\.?\b/g, "Court");
  s = s.replace(/\bPl\.?\b/g, "Place");
  s = s.replace(/\bHwy\.?\b/g, "Highway");
  s = s.replace(/\bFwy\.?\b/g, "Freeway");
  s = s.replace(/\bPkwy\.?\b/g, "Parkway");
  s = s.replace(/\bSte\.?\b/g, "Suite");

  // "St." before a name → Saint; "St" at end of address → Street
  s = s.replace(/\bSt\.?\s+([A-Z])/g, "Saint $1");   // "St. Patrick" → Saint Patrick
  s = s.replace(/\bSt\.?\b/g, "Street");              // "Main St" → Main Street

  // ── Common text symbols ───────────────────────────────────────────────────
  s = s.replace(/&/g, "and");
  s = s.replace(/#(\d+)/g, "number $1");    // #5 → number 5
  s = s.replace(/\bNo\.\s*(\d+)/g, "number $1"); // No. 4 → number 4

  // ── Ordinals (written as digits) ─────────────────────────────────────────
  // Leave these — ElevenLabs handles "1st", "2nd", "3rd", "4th" fine.

  // ── Markdown artifacts ───────────────────────────────────────────────────
  // [label](url) → label — a real tappable link in the displayed chat text
  // (e.g. the Morning Run Down's "My Life" link) would otherwise get read
  // aloud as literal brackets/parentheses/URL characters. Must run before
  // the bold/italic stripping below in case a link label itself is bolded.
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  // Strip bold/italic markers that sometimes leak into spoken text
  s = s.replace(/\*\*(.+?)\*\*/g, "$1");
  s = s.replace(/\*(.+?)\*/g, "$1");
  s = s.replace(/__(.+?)__/g, "$1");
  s = s.replace(/_(.+?)_/g, "$1");

  // ── Whitespace cleanup ───────────────────────────────────────────────────
  s = s.replace(/\s{2,}/g, " ").trim();

  return s;
}
