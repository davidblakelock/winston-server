// ─── Shared Google Weather API cache ─────────────────────────────────────────
// Single source of truth for all weather data in the app.
// All callers (briefing, live chat, WeatherCard, wind-down) call getCachedWeather().
// Google Weather API is called at most once per city per 3 hours across ALL callers.

export interface ForecastDay {
  dayName: string;
  date: string;      // ISO date string e.g. "2026-05-02"
  high: number;
  low: number;
  precipChance: number;
  condition: string;
  /** True for the entry representing today in the user's local timezone */
  isToday?: boolean;
}

export interface CachedWeather {
  city: string;
  temp: number;
  feelsLike: number;
  high: number;
  low: number;
  condition: string;
  precipChance: number;
  // Highest thunderstorm probability for today across daytime AND nighttime
  // (see fetchFromGoogle's comment on precipChance below for why both
  // matter) — surfaced as its own field rather than folded into
  // precipChance since "60% chance of a storm tonight" is a materially
  // different thing to warn about than "60% chance of light rain."
  thunderstormChance: number;
  humidity: number;
  windSpeed: number;
  uvIndex: number;
  uvIndexMax: number;
  pressureHpa?: number;
  forecastDays: ForecastDay[];
  fetchedAt: Date;
}

const TTL_MS = 3 * 60 * 60 * 1000;

interface CacheEntry {
  data: CachedWeather;
  expiresAt: number;
}

const weatherCache = new Map<string, CacheEntry>();

function cacheKey(lat: number, lon: number): string {
  return `${Math.round(lat * 1000)},${Math.round(lon * 1000)}`;
}

// ── Google Weather API response types ────────────────────────────────────────

interface GoogleCurrentConditions {
  weatherCondition?: {
    description?: { text?: string };
  };
  temperature?: { degrees?: number };
  feelsLikeTemperature?: { degrees?: number };
  relativeHumidity?: number;
  uvIndex?: number;
  precipitation?: {
    probability?: { percent?: number };
  };
  wind?: {
    speed?: { value?: number };
  };
  airPressure?: { meanSeaLevelMillibars?: number };
  currentConditionsHistory?: {
    maxTemperature?: { degrees?: number };
    minTemperature?: { degrees?: number };
  };
}

interface GoogleDayPartForecast {
  weatherCondition?: { description?: { text?: string } };
  precipitation?: { probability?: { percent?: number } };
  thunderstormProbability?: number;
  uvIndex?: number;
}

interface GoogleForecastDay {
  displayDate?: { year?: number; month?: number; day?: number };
  maxTemperature?: { degrees?: number };
  minTemperature?: { degrees?: number };
  daytimeForecast?: GoogleDayPartForecast;
  // Confirmed live (Dec 7): a day's RAIN chance was reported as a flat 5%
  // ("zero chance of rain" in one case) while the user experienced actual
  // storms — traced to this field being read only from daytimeForecast.
  // Google's daily forecast splits each day into a daytime window (~7am-7pm
  // local) and this nighttimeForecast window (~7pm-7am) with its OWN
  // separate precipitation/thunderstorm numbers; a storm arriving in the
  // evening lives entirely in this half and was previously invisible to
  // every consumer of CachedWeather.
  nighttimeForecast?: GoogleDayPartForecast;
}

async function fetchFromGoogle(city: string, lat: number, lon: number, tz = "UTC"): Promise<CachedWeather> {
  const apiKey = process.env.GOOGLE_WEATHER_API;
  if (!apiKey) throw new Error("GOOGLE_WEATHER_API not configured");

  const loc = `location.latitude=${lat}&location.longitude=${lon}`;

  const [currentResp, forecastResp] = await Promise.all([
    fetch(
      `https://weather.googleapis.com/v1/currentConditions:lookup?key=${apiKey}&${loc}&unitsSystem=IMPERIAL`,
      { signal: AbortSignal.timeout(10000) }
    ),
    fetch(
      `https://weather.googleapis.com/v1/forecast/days:lookup?key=${apiKey}&${loc}&days=10&unitsSystem=IMPERIAL`,
      { signal: AbortSignal.timeout(10000) }
    ),
  ]);

  const fetchedAt = new Date().toISOString();
  console.log(`[WeatherCache] Google fetch (${city}) — current HTTP ${currentResp.status}, forecast HTTP ${forecastResp.status} at ${fetchedAt}`);

  if (!currentResp.ok) throw new Error(`Google Weather currentConditions error for ${city}: ${currentResp.status}`);
  if (!forecastResp.ok) throw new Error(`Google Weather forecast error for ${city}: ${forecastResp.status}`);

  const [current, forecastData] = await Promise.all([
    currentResp.json() as Promise<GoogleCurrentConditions>,
    forecastResp.json() as Promise<{ forecastDays?: GoogleForecastDay[] }>,
  ]);

  const forecastDays = forecastData.forecastDays ?? [];

  // Day 0 = today (used for high/low only); Days 1–9 = the 9-day forecast shown to the user.
  // The native app labels the first entry "Tomorrow" and subsequent entries by weekday name,
  // so day 0 must stay excluded from mappedForecastDays.
  const today = forecastDays[0];
  const upcoming = forecastDays.slice(1);

  const high = Math.round(today?.maxTemperature?.degrees ?? current.currentConditionsHistory?.maxTemperature?.degrees ?? current.temperature?.degrees ?? 0);
  const low = Math.round(today?.minTemperature?.degrees ?? current.currentConditionsHistory?.minTemperature?.degrees ?? current.temperature?.degrees ?? 0);
  const uvIndexMax = today?.daytimeForecast?.uvIndex ?? current.uvIndex ?? 0;
  // Take the HIGHER of daytime (~7am-7pm local) and nighttime (~7pm-7am)
  // for both rain and thunderstorm chance — a once-a-day briefing describes
  // the whole day the user is about to live through, not just the daytime
  // half of Google's own forecast split. Confirmed live (Dec 7): this used
  // to read daytimeForecast only, so an evening storm sitting entirely in
  // nighttimeForecast was invisible — the briefing said "zero chance of
  // rain" while storms were in fact forecast for later that day.
  const todayPrecipChance = Math.round(Math.max(
    today?.daytimeForecast?.precipitation?.probability?.percent ?? 0,
    today?.nighttimeForecast?.precipitation?.probability?.percent ?? 0,
    current.precipitation?.probability?.percent ?? 0
  ));
  const todayThunderstormChance = Math.round(Math.max(
    today?.daytimeForecast?.thunderstormProbability ?? 0,
    today?.nighttimeForecast?.thunderstormProbability ?? 0
  ));

  // Compute today's date in CT — used to set isToday on the rare case the API
  // shifts days, but the first entry will always be tomorrow (day 1).
  const todayCT = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());

  const mappedForecastDays: ForecastDay[] = upcoming.map((day, index) => {
    const d = day.displayDate;
    let dayName = "—";
    let dateStr = "";
    if (d?.year && d?.month && d?.day) {
      dateStr = `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
      // Parse at noon UTC to avoid midnight-UTC → previous-day-in-CDT off-by-one.
      // e.g. new Date(2026,4,2) = midnight UTC = 7 PM May 1 CDT → wrong "Friday" label.
      // new Date("2026-05-02T12:00:00Z") = noon UTC = 7 AM May 2 CDT → correct "Saturday".
      const dateObj = new Date(`${dateStr}T12:00:00Z`);
      // First entry is always the next calendar day — label it "Tomorrow" so the
      // native app doesn't have to translate the weekday name itself.
      dayName = index === 0
        ? "Tomorrow"
        : dateObj.toLocaleDateString("en-US", { timeZone: tz, weekday: "long" });
    }
    return {
      dayName,
      date: dateStr,
      high: Math.round(day.maxTemperature?.degrees ?? 0),
      low: Math.round(day.minTemperature?.degrees ?? 0),
      precipChance: Math.round(day.daytimeForecast?.precipitation?.probability?.percent ?? 0),
      condition: day.daytimeForecast?.weatherCondition?.description?.text?.toLowerCase() ?? "",
      isToday: dateStr === todayCT,
    };
  });

  // Confirmed live (Dec 7): a Morning Run Down reported a 65°F high that a
  // same-day later query of the same location showed as 55.5°F — a genuine
  // live API response at generation time, not a stale cache read (the log
  // for that exact fetch shows a cache MISS, i.e. a fresh call). Google's
  // daily forecast model can legitimately revise a volatile day's number by
  // double digits over a few hours (most likely here: an incoming cold
  // front whose timing/severity sharpens as the day goes on), and there's
  // no "more correct" number available at generation time to use instead —
  // a morning briefing can only ever report the morning's best-available
  // model output. What WAS missing is any record of what that model output
  // actually was at fetch time, which made this unfalsifiable after the
  // fact. Logging the raw numbers (plus the exact day-0 date Google
  // returned, in case a day-index mismatch is ever the real cause instead)
  // so a future large swing can be confirmed as model revision — or ruled
  // out as something else — same day, not weeks later from memory.
  console.log(`[WeatherCache] Fetched values (${city}) at ${fetchedAt} — day0Date=${JSON.stringify(today?.displayDate)} high=${high} low=${low} precipChance=${todayPrecipChance} thunderstormChance=${todayThunderstormChance} condition=${current.weatherCondition?.description?.text}`);

  return {
    city,
    temp: Math.round(current.temperature?.degrees ?? 0),
    feelsLike: Math.round(current.feelsLikeTemperature?.degrees ?? current.temperature?.degrees ?? 0),
    high,
    low,
    condition: current.weatherCondition?.description?.text?.toLowerCase() ?? "conditions unknown",
    precipChance: todayPrecipChance,
    thunderstormChance: todayThunderstormChance,
    humidity: Math.round(current.relativeHumidity ?? 0),
    windSpeed: Math.round(current.wind?.speed?.value ?? 0),
    uvIndex: Math.round(current.uvIndex ?? 0),
    uvIndexMax: Math.round(uvIndexMax),
    pressureHpa: current.airPressure?.meanSeaLevelMillibars,
    forecastDays: mappedForecastDays,
    fetchedAt: new Date(),
  };
}

export async function getCachedWeather(city: string, lat: number | null, lon: number | null, tz = "UTC"): Promise<CachedWeather> {
  if (lat === null || lon === null) throw new Error(`[WeatherCache] No coordinates for "${city}" — skipping`);
  const key = cacheKey(lat, lon);
  const entry = weatherCache.get(key);
  const now = Date.now();

  if (entry && entry.expiresAt > now) {
    const minsLeft = Math.round((entry.expiresAt - now) / 60000);
    console.log(`[WeatherCache] HIT for ${city} (expires in ${minsLeft}m)`);
    return entry.data;
  }

  console.log(`[WeatherCache] MISS for ${city} — fetching from Google Weather API`);
  const data = await fetchFromGoogle(city, lat, lon, tz);
  weatherCache.set(key, { data, expiresAt: now + TTL_MS });
  return data;
}
