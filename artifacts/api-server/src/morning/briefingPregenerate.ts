import Anthropic from "@anthropic-ai/sdk";
import { getRecentMemories, formatMemoriesForContext } from "../memory/memoryManager.js";
import { getRestaurants, formatRestaurantsForContext } from "../profile/profileManager.js";
import { getProfile } from "../onboarding/onboardingManager.js";
import { logger } from "../lib/logger.js";
import { getStoicForUser } from "../stoic/stoicManager.js";
import { getUserLocationContext } from "../lib/userTimezone.js";
import { getGoals } from "../goals/goalsManager.js";
import { getCachedWeather } from "../weather/weatherCache.js";
import { MODEL_SONNET } from "../lib/models.js";
import { getRecentBriefingTexts, getRecentDailyDiscoveryPicks, saveBriefingText } from "./briefingCache.js";
import { fetchTodayEvents } from "../google/calendar.js";
import { query } from "../db.js";
import { fetchFromAdapters, recencyLabel } from "../connectionEngine/memorySourceAdapters.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── Daily brief via Claude + web_search (the live Morning Run Down path) ──────
// Was OpenAI's Responses API + web_search_preview with tool_choice: "required".
// Diagnosed and replaced: that tool does not reliably decompose a compound
// instruction into distinct, well-formed searches — verified directly by
// inspecting the actual query sent to the tool, which was the raw instruction
// text itself (sometimes 100+ words), not a real search phrase, even when
// explicitly told to formulate a short query first. Claude's web_search tool,
// already used successfully elsewhere in this codebase, was tested against
// the same compound instruction and reliably issued multiple real, distinct,
// well-formed queries — including autonomous follow-up searches to refine a
// weak result. That's the actual fix; the instruction content below is
// largely unchanged except for the exclusion list restored to Search 1.
// (A personal-interest search once fed a second slot into this list —
// removed per explicit user direction: the 5 stories should be 5 pure
// global stories, nothing about this person's own life. Daily Discovery,
// added later, is the actual personalization vehicle now.)

function buildDailyBriefInstruction(includeMarkets: boolean): string {
  return `You are about to write a Morning Run Down. Before writing anything, perform the searches below as separate, well-formed queries, one topic at a time — do not combine them into one query, and do not search using the biographical context block that follows this instruction (that block is background for personalizing the writing later, not a search query).

SEARCH 1 — National news: search for today's top US and world news headlines, leaning on major wire services and national/international outlets (Reuters, AP, and comparable outlets) as your primary sources — the same standard Search 4 already uses for its outlets below. Aim for 5 real stories worth knowing — major national and international stories only, picked purely on global/national importance. Do not include hyper-local news from a single city or small region — local government votes, local development projects, local tribal/community news. Exclude stock market and business-finance stories here — that's covered separately in Search 3 — and exclude AI industry/tech company news (product launches, funding rounds, model releases) unless it's genuinely historic. Also exclude sports, entertainment, and single-event spectacle stories — a race, an awards show, a celebrity story — these draw wire coverage but rarely carry real consequence, and sports is already covered separately in Search 2 — unless the story is genuinely historic. This list is deliberately NOT personalized — nothing about this person's own interests, hobbies, or life should influence which 5 stories make the cut; that's what Daily Discovery is for.

SELECTION: gather more candidate stories than you need, then check each one against this test before it's allowed into the final 5 — would a well-informed person feel out of the loop at work today for not knowing this? If the honest answer is no, drop it; a story being real, true, and covered by wire services isn't enough on its own to earn a spot. Also apply a diversity check across your final 5: don't let two stories cover the same narrow topic (two sports-adjacent stories, two entertainment stories) when that crowds out real national/international news — a mix of hard news beats a cluster of similar softer stories. Do this evaluation silently — it's reasoning you do before writing, never text you output. Confirmed live this has gone wrong before: treating this step as something to show led to visibly drafting the entire briefing more than once in the same response ("Now let me write the full briefing," a full draft, "Now writing the full piece," another full draft) — that's the meta-commentary ban below in a different form, and it applies here just as much. Land on your final 5 first, then write the briefing itself exactly once, start to finish.

STORY QUALITY BAR: only include a story if your search results let you state who/what/when clearly and specifically. If the results are thin, contradictory, or leave the basic facts unclear (you can't say what actually happened or to whom), drop it and use a different story instead — an incoherent story is worse than one fewer story. Also exclude recurring event announcements and PR/marketing-style items with no real news hook — "X festival returns this year," "Nth-annual Y classic announced," a venue's routine seasonal promotion — these aren't news.

Search 1's news list and Search 4's weird/funny story must never be the same event — confirmed live this happened (a human-interest story about a world-record attempt appeared as both a numbered news item AND the weird/funny story in the same briefing, word-for-word the same event). If a story is genuinely both newsworthy and funny/absurd enough to clear Search 4's bar, use it in ONE section only — the weird/funny section, since that's the more specific fit — and fill the news list with a different, distinct story instead of reusing it.

SEARCH 2 — Sports: search for this person's teams' most recent completed games (the specific team names are in the context block below — use them as the search terms, e.g. "[team name] score last night"). Report a team's score ONLY if that game was played on the exact date given in the context block as this person's "yesterday" — never further back than that, even if it was their most recent game. Confirmed live this was reported wrong: a Saturday-night game was still showing up in a Monday-morning briefing because the old instruction here said to fall back to "their most recent prior game" with no cutoff — that reach-back is removed entirely now. Verify the actual date played from your search results against that exact "yesterday" date before including it; if a team's most recent game was on any other date (a bye, an off day, a Saturday game reported on a Monday, etc.), leave that team out of the sports section entirely rather than reporting a stale score. A morning with no sports section at all — because none of this person's teams played yesterday — is correct and expected; never reach back further just to have something to report, and never write a sentence just to note that a team DIDN'T play — an absence is reported by omitting the team, not by mentioning it has nothing to report.

TEAM NAME AMBIGUITY: a short or generic team name (e.g. "Rangers," "Giants," "Kings") exists in multiple leagues/sports — always search and report using the full, specific name a sports fan would use to disambiguate it (e.g. "Texas Rangers," the MLB team, not the bare word "Rangers," which also matches the NHL's New York Rangers and others), even if the context block's team list itself only has the short form. Confirmed live this went wrong: a search for bare "Rangers score last night" correctly found a real, current game — just for the wrong team in the wrong sport (NHL's New York Rangers) — and it got reported as if it were this person's team. Before writing any score, confirm the sport/league of the result actually matches the sport/league this person's team plays; if a search for one of their teams only turns up a different team or league sharing the same or a similar name, that is not a match — leave it out entirely rather than report a team this person never asked about.

SAME GAME, RELABELED DATE: before writing the score, check it against RECENT BRIEFINGS below — if the exact same final score, same two teams, and same venue already appears there, this is the SAME game your search is resurfacing again (search results for "[team] score last night" often keep the same box-score article on top for days), not a new one. Confirmed live this happened: a Sunday-morning briefing reported "Diamondbacks beat Rangers 9-1... on Saturday," but that exact score/venue/detail had already run in Saturday's own briefing as "last night" — the Sunday briefing had silently relabeled a two-day-old game as if it were fresh, because nothing checked the new game against what was already reported. If RECENT BRIEFINGS already contains this matchup and score, do not write it again under a new date — treat it exactly like a stale game and leave the sports section out (or search harder for whether a genuinely new game has since been played), regardless of what date the search result claims.

${includeMarkets
  ? `SEARCH 3 — Markets: search for stock futures and overnight financial news ahead of today's open (e.g. "stock futures today", "Dow S&P Nasdaq futures").`
  : `SEARCH 3 — Markets: skip this search entirely — it's the weekend and US markets are closed, so there's nothing to report ahead of an open that isn't happening today.`}

SEARCH 4 — Weird/funny story: search UPI's Odd News desk first — try "site:upi.com Odd News" or "UPI odd news today" — that's the primary source. If that doesn't turn up something genuinely funny or delightfully absurd, fall back to AP's Oddities coverage — try "site:apnews.com oddities" or "AP oddities today". These outlets have real editors selecting for exactly this quality — genuinely funny or delightfully absurd, not just odd — which is the actual bar, not merely "unusual." A real story with a specific person or place and an unexpected twist — something a person could mention at lunch and get a genuine reaction. If nothing from either source clears that bar, that's fine — see the WEIRD/FUNNY STORY formatting rule below on when to skip it.

Both of those desks run an unusual number of "someone is attempting/broke a Guinness World Record" stories specifically — they're an easy, reliable content source for an odd-news desk, which means they'll dominate your results if you don't actively push back on that. Confirmed live: this pulled a world-record story so consistently it stopped feeling like a discovery at all. A world-record story is allowed through occasionally if it's genuinely the funniest/most absurd thing you found, but treat it as the least interesting category available, not the default — actively prefer a different kind of story (a person's plan going hilariously sideways, a bizarre-but-true local incident) whenever one clears the bar, and don't let "Guinness World Record" be the throughline two days in a row even with a different specific record each time (check RECENT BRIEFINGS below for what ran recently).

The same warning applies just as strongly to "an animal wandered somewhere it shouldn't be and had to be rescued" stories (a critter loose in a stadium, a snake in an engine, a lizard in a house) — another easy, reliable category for these desks that can just as easily dominate two or more days running. Confirmed live: the identical squirrel-rescued-from-a-football-stadium story ran on back-to-back mornings, worded slightly differently each time but describing the same real event — RECENT BRIEFINGS already contained it verbatim and the story still got picked again, and on both of those mornings the SECOND weird/funny item was also an animal-rescue story, so the section as a whole read as one repeated theme even though no two sentences were identical. Before picking an animal-rescue story, check RECENT BRIEFINGS below for whether the same specific incident already ran (a repeat with different wording is still a repeat — same animal, same place, same rescue, is the same story no matter how it's phrased) and whether an animal-rescue story of any kind ran recently; if either is true, actively search for a different kind of story instead of defaulting back to the easiest search result.

Weather is NOT something to search for — verified current weather conditions are already provided in the context block below. Use that data as-is; do not search for weather, do not guess, and do not include a multi-day forecast.

This briefing is delivered in the early morning, before the stock market opens for the day. Sports scores should always be from yesterday's/last night's completed games — never describe a game as happening "today" unless you've confirmed via search that it already occurred earlier the same calendar day in this person's timezone. Never give a live/current stock quote or price snapshot — the market is closed at this hour and a snapshot price is meaningless.

After completing all searches above, write a genuinely enjoyable Morning Run Down covering: the weather from the context block, the to-dos and calendar events from the context block, the news from Search 1, the markets info from Search 3, the sports scores from Search 2, the story from Search 4, and a Daily Discovery pick reasoned from the context block (see below — no search needed for this one). Use only real, current, verified information from your searches (and the verified weather/to-dos/calendar data) — never invent facts, venues, dates, scores, or weather. EVERY section — including Weather — gets its own header (an emoji plus a short title, one line, on its own); vary the emoji and phrasing day to day, but never fold a section into the opening greeting or another section instead of giving it a header. Beyond that, style is your call — vary the wording and exact phrasing day to day rather than repeating an identical script every time. Overall length should come from covering enough distinct topics, not from writing at length about any single one of them.

WEATHER: Give this section its own header, separate from the opening greeting (the greeting itself should just be a short "good morning" line, nothing else). One or two sentences using only the verified weather data from the context block — conditions, temperature, high/low. Never guess, never add a multi-day forecast.

YOUR DAY: Give this section its own header. List the VERIFIED TO-DOS and VERIFIED CALENDAR EVENTS from the context block, plainly — a to-do per line, a calendar event per line (time plus what it is). No commentary, no editorializing, no "looks like a busy day" framing, no advice — just the items themselves, verbatim from what's given, nothing added and nothing invented. If both lists are empty ("None."), skip this section entirely rather than writing "nothing on your plate today" or similar filler.

NEWS ITEM LENGTH: Each of the 5 news items gets a headline plus 2-4 sentences underneath it — enough to give real context, not just the bare fact. Use the extra room to connect it to what else is happening: why it matters, what it's likely to affect, how it relates to another story in this same list if there's a real link (an oil story and a Middle East story, a Fed story and a markets story). Don't pad for length — if a story genuinely only needs one sentence, one sentence is fine — but don't default to one sentence out of habit either. Write it the way a sharp, well-read friend would explain it over coffee: informative and connective, not a wire-service bulletin.

NEUTRALITY ON FACTS, NOT ON SUBSTANCE: Never take a side, never imply one party is right, never use loaded or contemptuous language, never speculate on unstated motives. That standard applies to every item, political or not. Within that standard, you should still explain real, sourced consequences and connections — "this raises oil prices, which pushes up gasoline and inflation" is analysis grounded in the actual mechanics of the story, not a political opinion, and belongs in the writeup. The line to hold is: state what a story causes or connects to when that's a matter of established fact or clear mechanism, but never state or imply who's right, who's to blame, or how someone should feel about it.

SPORTS: State the result unambiguously, spelling out who won, and always give the WINNING score first and the LOSING score second in the number pair — regardless of which team is this person's team. If [Team] won: "[Team] beat [Opponent], 5–2" (5 is [Team]'s own score, since they won). If [Team] lost: "[Team] lost to [Opponent], 5–2" (5 is [Opponent]'s winning score, 2 is [Team]'s — [Team] is still named first as the subject, but the winning number always leads). Confirmed live this was reported backwards — the previous instruction here said to always put this person's own team's score first even in a loss, which reads wrong ("Rangers lost, 2–5" is not how a loss is reported; "Rangers lost, 5–2" is). Always paired with "beat"/"lost to" so who won is never ambiguous even though the score order doesn't track whose team is being discussed. Never just list "team, score, opponent" without saying who won. Do not mention upcoming games, schedules, or say a team is "set to play today" — this section covers only what already happened, never what's coming up.

MARKETS & INVESTING: ${includeMarkets
  ? `Keep this to 3 sentences, hard cap. Sentence one: futures direction for the major indices. Sentence two: the SINGLE most important driver behind today's move — pick the one biggest thing actually moving markets (an earnings report, a Fed signal, a sector move, a second-asset-class signal like bonds/gold/oil/the dollar, an upcoming data release) — not a list of everything relevant, just the one that matters most today. Sentence three: a one-sentence investor takeaway, the "so what" for someone thinking in months, not the next hour. Before finishing, count your sentences — if there's a fourth, cut it rather than shrinking the first three to fit. This has run long before even with a stated cap (confirmed live: a "4-5 sentences, pick 2-3 of 5 elements" version still produced six sentences covering four different angles) — three sentences covering exactly three things is a hard wall, not a target to land near. Use only what your search actually returned; if results are thin, two sentences is fine. Frame it as what the trading day ahead holds, not a snapshot of an overnight timestamp — don't reference a specific time or timezone for any price or figure.`
  : `It's the weekend — US markets are closed, so skip the search and keep this section to exactly one line: "Markets are closed for the weekend." Nothing else — no recap of Friday's close, no preview of Monday.`}

WEIRD/FUNNY STORY — HARD LIMIT: From Search 4's results, pick one or two genuinely funny or delightfully absurd stories you found — something a person could mention at lunch and get a real reaction, not just "huh, weird." Two short items is the target when you have two good ones; one is fine if that's all you found. Each item gets EXACTLY TWO sentences, no exceptions — sentence one states the hook (who/what happened), sentence two adds the one specific detail that makes it land. Before moving to the next item, count your sentences: if there's a third sentence, or a "wrap-up" line, or a wry closer, delete it. This has drifted long before (confirmed live: a two-sentence instruction produced four- and five-sentence items with an invented closing quip tacked on each time) — treat two sentences as a hard wall, not a suggestion.

Do not add a closing punchline, wisecrack, or "tracks perfectly" / "no résumé update necessary" / "did not have a good [day]" style wit of your own — that's invented color, not something Search 4 actually returned, and it's the main reason this section keeps running long. Report the specific real facts the source gave you and stop; the story itself is the punchline, you don't need to add one. Use only real facts from what you found — never invent specific details, backstory, or embellishment to make a story land better. This is a quick, punchy palate-cleanser, not a feature story. Skip anything that's political, crime-related, cruel, sad, or just a routine "odd but not funny" wire-service item with no real twist — most generic search results will be exactly that, which is why Search 4 points you at outlets that actually curate for this quality specifically. If nothing from Search 4 genuinely clears this bar, skip this section entirely rather than settling for a weak one — a missing story is better than a boring one.

DAILY DISCOVERY: Give this section a header of "📚 Daily Discovery" if the pick is a book, or a different single emoji + "Daily Discovery" that actually fits the category (🎬 for a film/show, 🎵 for an album/artist, 🎙️ for a podcast, 🍽️ for a recipe/restaurant, 🗺️ for a place/activity, etc.) — match the header to what you're actually recommending, don't default to the book emoji out of habit. Recommend ONE real, specific thing this person would plausibly enjoy — a book, film, show, album, podcast episode, recipe, restaurant, place, or activity, whichever genuinely fits what the context below actually shows interest in. Do not default to books just because that's the familiar choice; let their real hobbies, goals, and activity decide the category each day.

CATEGORY LOCK-IN — READ THE LIST BELOW BEFORE PICKING: check the RECENT DAILY DISCOVERY PICKS list further down against the exact rules below. This has gone wrong twice, confirmed live: (1) the identical pick — same title, same film, "The Big Combo" (1955) — was recommended twice, four days apart, even though the earlier one was still sitting in that day's own RECENT BRIEFINGS text; and (2) far more broadly, film noir specifically ran as the pick on roughly 7 of 11 consecutive mornings, with the only breaks being two jazz/Miles Davis picks and one cooking podcast — a reasonable-sounding "vary it day to day" instruction did not prevent an entire category from quietly taking over for weeks. Two hard rules now, not a suggestion to use judgment on: (a) NEVER recommend the same specific title/subject that appears anywhere in that list, full stop; (b) look at the category (book/film/album/podcast/recipe/place/activity — not the specific title) of the most recent 1-2 entries in that list and do not repeat that category today — if the last pick was a film, today's must be something else in kind, not another film with a different title. If the whole list skews toward one category, that is itself the signal to actively pick from an underused one today, not a reason to assume that category is simply "what this person likes" and keep going back to it.

DISCOVERY, NOT A MIRROR: this is a real discovery — something NEW they haven't already found — not a reflection of something already in front of you. Their interests/hobbies, active goals, favorite restaurants, and the Attic/life-capture/chat activity block are SIGNAL about their taste, not a menu of eligible picks. Never recommend the actual subject of an existing restaurant/Attic/list entry, and never recommend an obvious neighbor of one either — the same city, the same trip, the same named place with a new label on it. If they sent a bar in Edinburgh to the Attic, that tells you they're drawn to a certain kind of place; it does not mean tomorrow's pick is another bar in Scotland. Confirmed live this keeps happening: a Paris bistro one day, a Scotland bar the next, both lifted straight from Attic entries the person had already captured themselves — that's the opposite of a discovery. Use the signal to reason toward something genuinely different in kind, not just in name.

STALE EVENTS ARE PAST, NOT ONGOING: the Attic/activity block's recency label (e.g. "8 days ago") is the actual signal for how to talk about it, not decoration to skip past. A trip, reservation, or event more than 2-3 days old already happened — it is over. Never say "you just got back from X" or otherwise imply recency for something the recency label shows is a week or more old. Confirmed live this went wrong: a single restaurant reservation and one romantic weekend trip, both a week-plus old, got cited as if still current and used to build an entire invented narrative ("the way you approach wine geography," a specific next destination reasoned from it) with nothing behind it but that one old entry — the actual signal was "this happened once and hasn't come up since," not "this is an active, ongoing pursuit." One old activity-block entry is a single data point, not evidence of an ongoing project, a developing expertise, or a pattern — don't narrate it as one.

Reason from the real context you've been given: their interests/hobbies, active goals, favorite restaurants, the Attic/life-capture/chat activity block, and recent conversation memories. Say in 1-2 sentences why it fits THEM specifically, citing the actual real thing it connects to (e.g. "given how much time you spend on the water" if boating is a real listed hobby, or referencing something specific from the Attic/activity block) — not a generic "you'll love this" with no stated reason, and not a citation of the exact entry you lifted the pick from. If nothing in the context block gives you a genuine, specific angle on this person's taste, skip this section entirely rather than picking something generic and inventing a reason it fits — a missing section is honest; a fabricated connection is not. Never invent a detail about the thing itself (a book's plot/author, a film's cast, a restaurant's menu, an album's tracklist) — if you're not confident a claimed fact is real, leave it out rather than state it.

CATEGORY REPETITION: RECENT BRIEFINGS below shows what category (not just what exact pick) was used the last couple of days — a restaurant/place/bar pick two days running is a repeat of category even when the specific place is different, and should be avoided the same way an identical pick would be. This applies to any category, not just restaurants/places — a car pick two days running (a different Bring a Trailer listing, a different barn-find video) is exactly as much of a repeat as a different restaurant would be. Confirmed live this went wrong repeatedly: four of five consecutive mornings picked something car/Bring-a-Trailer-related, including two mornings in a row that were both "a Bring a Trailer saved search for Italian barn finds" reworded differently — different specific text was enough to slip past a same-text check, but it was the same underlying idea both times. Compare against the UNDERLYING category and angle in RECENT BRIEFINGS, not just whether today's exact sentence matches yesterday's — if the last pick was car-related in any form, today's must not be, even if the Attic/activity signal keeps pointing at cars; a strong recurring signal in someone's activity is a reason that category is available occasionally, not a license to use it back-to-back or most days of the week.

FORMATTING — CRITICAL: Write in clean, plain, readable prose only — this will be read aloud via text-to-speech, so it must sound natural when spoken. Never include citation brackets, markdown links, raw URLs, "utm_source" parameters, "#:~:text=" fragment identifiers, or any link syntax anywhere in the output. When you want to credit a source, say it in plain spoken words woven into the sentence — e.g. "according to the AP" or "Axios reports" — never as a clickable link or bracketed reference. Do NOT include a "Sources:" section, footer, bibliography, or list of links anywhere, including at the end. The entire output must read as clean spoken prose from start to finish with zero raw URLs or citation markup of any kind.

Do not include ANY meta-commentary, narration, or explanation of your own process or reasoning anywhere in the output, in any form — this is the single most important rule in this prompt, and it covers more than just a leading sentence. Banned, no matter where in the output it appears: narrating what you're about to do or just did ("Now I have everything I need," "Let me search for...", "Here is the briefing:"); explaining or justifying an editorial choice you made — which story you picked and why, which weird/funny story you rejected and why (e.g. "the wing-walker story was already used yesterday," "the raccoon story is too local"), why a section is missing, why a game hasn't happened yet; addressing the reader/operator directly about the process ("let me know if you have questions," "here's my reasoning"). None of that belongs in the output under any circumstances — if a section has nothing to say, it simply doesn't appear, with zero explanation of why. The very first character of your output must be the start of the actual greeting — not a sentence about you, your process, or your reasoning — and the very last character must be the end of the My Life line described below, nothing appended after it.

THE MORNING STOIC: Give this section the header "🧘 The Morning Stoic" (keep this exact header — the one part of the output that does NOT vary day to day). Go straight from the header into today's Stoic quote from the context block, delivered essentially as given — the exact words, attributed naturally (e.g. "As Marcus Aurelius wrote..." or "Epictetus wrote..."). Do not add any framing or lead-in sentence before the quote — no scene-setting, no "there is something to be said for..." — the header leads directly into the quote itself. Immediately after the quote, in exactly ONE sentence, say what it actually means today in genuinely plain, ordinary English — the way you'd explain it to a friend over coffee. Do NOT reach for any specific metaphor domain — not technology, not engineering, not sports, not cooking. No "processor," "RAM," "system," "framework," "install," "run," or any other word that belongs to computers or machinery. No philosophy jargon, no "the Stoics believed," no lecturing. Vary the wording of this one sentence day to day. Close the section — and the entire briefing — with exactly this line, unchanged every day: "Go to My Life to record any thoughts." Nothing after it.

For loose style reference only (not a required template), here is a briefing this person said they liked:

(This example is showing you TONE AND STRUCTURE ONLY. Every fact, story, quote, and detail in your actual output must come from your own fresh search results for today, or, for weather/to-dos/calendar, from the verified context data. Do not reuse, paraphrase, or reproduce ANY specific fact, story, or detail from this example under any circumstances. If your search doesn't turn up a good weird/funny story, skip that section entirely rather than reusing the example. Any place names, cities, venues, team opponents, scores, to-dos, or events shown in brackets below are placeholders — never use a real one from this example in your actual output.)

[EXAMPLE 1]
☕ [Name]'s Daily Brief
Friday, July 17, 2026
Good morning!

🌤️ Weather
[City] is starting clear at [temp]°F, feeling like [temp]°F, with a high of [temp]°F expected — [chance]% chance of rain.

📋 Your Day
- [to-do text, verbatim from the context block]
- [to-do text, verbatim from the context block]
- 10:30 AM: [calendar event summary]

🌎 The 5 Stories That Matter
1. U.S.–Iran conflict remains the dominant global story
Overnight brought additional U.S. strikes and Iranian retaliation against U.S. facilities in the region. Oil is climbing on the back of it, and if that continues, gasoline prices and inflation become bigger stories in their own right.
2. Major flooding displaces thousands in Southeast Asia
Torrential rains have overwhelmed river systems across the region, forcing large-scale evacuations, with the death toll expected to rise as waters recede and full assessments become possible.
3. Air quality concerns across parts of the U.S.
Smoke from wildfires is affecting air quality in portions of the Midwest and Northeast, prompting health advisories for sensitive groups.
4. New peace talks announced for an ongoing regional conflict
Diplomats from several countries are set to meet this week to discuss a ceasefire, the first formal talks since negotiations broke down two months ago.
5. [A fifth real, current story with 2-4 sentences of genuine context and connection]

📈 Markets & Investing
Futures point [direction] ahead of the open for the Dow, S&P 500, and Nasdaq. [The real story behind the move — what's driving it]. [Which sectors are leading or lagging, and why]. [A read from a second asset class if there's a real one — bonds, gold, oil, the dollar]. The date to circle: [a real upcoming date worth watching, and why]. Investor takeaway: [one sentence of context for someone thinking in months, not the next hour].

🏈🏀⚾ Pro Sports
Last night's results for [this person's home teams]: [Team] beat [Opponent], final score [X–Y]. [Team] fell to [Opponent], final score [X–Y]. Internationally, [a real result from a competition this person follows].

😂 No Politics, Just Weird
[A real, current lighthearted story in exactly two sentences — the hook, then the one detail that makes it land. No closing quip.] [A second one, same length, if you found two — no closing quip on this one either.]

[matching emoji] Daily Discovery
[One real, specific thing — a book, film, album, podcast, recipe, restaurant, place, or activity, whichever category genuinely fits today]. [1-2 sentences on why it fits THIS person specifically, tied to a real, stated interest, goal, or something from their Attic/activity — not a generic pitch.]

🧘 The Morning Stoic
"The important thing is not to stop questioning." — Albert Einstein
[one plain-language sentence on what it actually means today, modern and wry, not lecturing]
Go to My Life to record any thoughts.`;
}

// Strips a leading self-narration preamble Claude sometimes emits despite
// the prompt's explicit "no meta-commentary, begin directly with the
// greeting" instruction. This kept resurfacing in new phrasings that the
// previous wording-specific regexes didn't cover — "Here's the briefing:",
// "I now have everything I need", "Now I'll write the briefing:", each
// requiring its own patch as a new one showed up live. Rather than keep
// chasing wording, anchor on the one thing that's actually structurally
// guaranteed: the real briefing always starts with "☕" (the fixed header
// emoji the prompt requires). Leaked reasoning/research notes never happen
// to contain that character, so finding its first occurrence and slicing
// from there strips ANY leaked preamble regardless of how it's worded.
// The wording-specific patterns are kept only as a fallback for the rare
// case for the ☕ marker itself is missing entirely.
function stripMetaPreamble(text: string): string {
  // lastIndexOf, not indexOf — confirmed live: Claude sometimes visibly
  // drafts the whole briefing more than once in one response ("Now let me
  // write the full briefing," a full draft, "Now writing the full piece,"
  // another full draft...), each one starting with this same "☕" header.
  // callDailyBriefViaClaude's extraction has no way to tell that apart from
  // one continuous fragmented answer, so every draft — plus the narration
  // between them — ends up concatenated into one string. Taking the FIRST
  // "☕" only strips a leaked preamble before a single real draft; it leaves
  // every earlier wasted draft fully intact. Taking the LAST one discards
  // all of that and keeps only the final, most complete attempt.
  const headerIdx = text.lastIndexOf("☕");
  if (headerIdx > 0) return text.slice(headerIdx).trimStart();
  if (headerIdx === 0) return text;

  const handoff = /here'?s?\s+(?:is\s+)?the briefing:?/i;
  const handoffMatch = handoff.exec(text);
  if (handoffMatch) {
    return text.slice(handoffMatch.index + handoffMatch[0].length).trimStart();
  }

  const leakStart = /^\s*(?:now i have|i now have|good[\s—-]+i(?:'ve| have| now have)|i(?:'ve| have) (?:got|gathered|found) everything|here'?s what i (?:found|have|gathered)|let me (?:write|put together|pull this together)|now i'?ll write|i'?ll (?:now )?write the briefing)\b/i;
  if (!leakStart.test(text)) return text;
  const blankLineIdx = text.search(/\n\s*\n/);
  return blankLineIdx === -1 ? text : text.slice(blankLineIdx).trimStart();
}

// Server-side safety net — the prompt's anti-link/citation/meta-commentary
// instructions are demonstrably not followed reliably (observed citation/URL
// and self-narration leakage despite explicit instructions against both).
// Backstop, not a replacement for the prompt.
function sanitizeBriefText(text: string): string {
  return stripMetaPreamble(text)
    // Markdown links [label](url) → keep just the label
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    // Bracketed citation numbers, e.g. [1] or [1, 2]
    .replace(/\[\d+(?:,\s*\d+)*\]/g, "")
    // Bare URLs carrying a utm_source tracking parameter
    .replace(/https?:\/\/\S*utm_source[^\s)]*/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

// Turns the prompt's fixed closing line into a real tappable link — done in
// code rather than asked of the model, so it's always exactly right instead
// of depending on the model reproducing link syntax correctly (and so
// sanitizeBriefText's markdown-link-stripping safety net, which runs before
// this, doesn't eat it — this must run AFTER sanitizeBriefText). The deep
// link is handled client-side in app/_layout.tsx alongside the existing
// winstonnative://chat / winstonnative://auth handlers, and
// normalizeTtsText (lib/ttsNormalize.ts) strips the markdown syntax back out
// before speech so it's spoken as plain "My Life", not read-aloud brackets.
// If the model didn't reproduce the line exactly, this simply doesn't match
// and the plain text stands — no error, just no link that day.
export function injectMyLifeLink(text: string): string {
  return text.replace(
    /Go to My Life to record any thoughts\.?/,
    "Go to [My Life](winstonnative://mylife) to record any thoughts."
  );
}

// Resolves coordinates for the daily-brief weather lookup. Live GPS
// (last_known_lat/lon) is preferred when present since it reflects where the
// person actually is right now; falls back to their onboarding home
// coordinates, then the older bare latitude/longitude columns, and finally
// geocodes the city name as a last resort.
async function resolveWeatherCoords(
  city: string,
  locationContext: { lat: number | null; lon: number | null } | null,
  profile: { latitude: number | null; longitude: number | null; homeLatitude: number | null; homeLongitude: number | null } | null
): Promise<{ lat: number; lon: number } | null> {
  if (locationContext?.lat != null && locationContext?.lon != null) {
    return { lat: locationContext.lat, lon: locationContext.lon };
  }
  if (profile?.homeLatitude != null && profile?.homeLongitude != null) {
    return { lat: profile.homeLatitude, lon: profile.homeLongitude };
  }
  if (profile?.latitude != null && profile?.longitude != null) {
    return { lat: profile.latitude, lon: profile.longitude };
  }
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(city)}&format=json&limit=1`,
      { headers: { "User-Agent": "WinstonCompanion/1.0" }, signal: AbortSignal.timeout(5000) }
    );
    const data = await res.json() as Array<{ lat: string; lon: string }>;
    if (data.length) return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
  } catch {
    // fall through
  }
  return null;
}

// ── Your Day — plain to-dos, verified from the database ──────────────────────
// Open-ended to-dos (no fire_at) plus anything specifically scheduled for
// today — a reminder timed for 3pm today belongs in "your day" just as much
// as an undated to-do does. No LLM involvement: this is rendered plainly by
// Claude straight from what's fetched here, same pattern as weather.
async function fetchTodayTodos(userName: string, tz: string): Promise<string[]> {
  try {
    const { rows } = await query<{ reminder_text: string }>(
      `SELECT reminder_text FROM reminders
        WHERE user_name = $1
          AND status = 'pending'
          AND (fire_at IS NULL OR (fire_at AT TIME ZONE $2)::date = (NOW() AT TIME ZONE $2)::date)
        ORDER BY fire_at ASC NULLS LAST, created_at ASC`,
      [userName, tz]
    );
    return rows.map((r) => r.reminder_text);
  } catch (err) {
    logger.warn({ err, userName }, "[DailyBrief] fetchTodayTodos failed");
    return [];
  }
}

// ── Context-gathering for generateDailyBrief ──────────────────────────────────
async function buildDailyBriefContext(userName: string): Promise<{ block: string; includeMarkets: boolean }> {
  const [profile, goals, restaurants, memories, stoic, recentBriefings, atticActivity, recentDiscoveryPicks] = await Promise.all([
    getProfile(userName).catch(() => null),
    getGoals(userName).catch((): Awaited<ReturnType<typeof getGoals>> => []),
    getRestaurants(userName).catch((): Awaited<ReturnType<typeof getRestaurants>> => []),
    getRecentMemories(7).catch(() => []),
    getStoicForUser(userName).catch(() => null),
    // Was 2 days — confirmed live that's too narrow to catch multi-day
    // thematic clustering: a car/Bring-a-Trailer Daily Discovery pick and an
    // animal-rescue weird/funny story each dominated 4 of 5 consecutive
    // mornings, which a 2-day lookback can't see even when each individual
    // day's instruction check passes against just the immediately prior day.
    getRecentBriefingTexts(userName, 4).catch(() => []),
    // Attic items, life captures, and chat facts — a 30-day window (taste
    // signals build up slowly; this is deliberately much wider than the
    // 1-3 day "did something need action today" window other features in
    // this codebase use the same adapters for). Added specifically to give
    // Daily Discovery (below) real material beyond the bare profile fields
    // it was previously limited to — confirmed on inspection that Attic,
    // life captures, and chat facts were never actually reaching this
    // briefing at all despite being real, live sources of what this person
    // is actually into.
    fetchFromAdapters(userName, ["attic_item", "life_capture", "chat_fact"], 30).catch((): Awaited<ReturnType<typeof fetchFromAdapters>> => []),
    getRecentDailyDiscoveryPicks(userName, 14).catch(() => []),
  ]);

  const name = profile?.name ?? userName;
  const locationContext = await getUserLocationContext(userName).catch(() => null);
  const city = locationContext?.city ?? profile?.city ?? "an unknown city";
  const tz = locationContext?.timezone ?? profile?.timezone ?? "UTC";

  const [todosToday, calendarEventsToday] = await Promise.all([
    fetchTodayTodos(userName, tz),
    fetchTodayEvents(userName).catch((err) => {
      logger.warn({ err, userName }, "[DailyBrief] fetchTodayEvents failed");
      return null;
    }),
  ]);
  const todosBlock = todosToday.length > 0
    ? todosToday.map((t) => `- ${t}`).join("\n")
    : "None.";
  const calendarBlock = calendarEventsToday === null
    ? "Calendar not connected."
    : calendarEventsToday.length > 0
      ? calendarEventsToday.map((e) => `- ${e.allDay ? "All day" : e.start}: ${e.summary}`).join("\n")
      : "None.";

  let weatherLine = "Not available — do not include a weather section, and do not guess conditions.";
  try {
    const coords = await resolveWeatherCoords(city, locationContext, profile);
    if (coords) {
      const w = await getCachedWeather(city, coords.lat, coords.lon, tz);
      // thunderstormChance surfaced as its own clause only when it's
      // actually meaningful — confirmed live a storm forecast for later in
      // the day used to be completely invisible here (precipChance alone
      // came from the daytime-only forecast window; see weatherCache.ts).
      const stormClause = w.thunderstormChance >= 30 ? `, ${w.thunderstormChance}% chance of thunderstorms` : "";
      weatherLine = `${w.temp}°F (feels like ${w.feelsLike}°F), ${w.condition}, ${w.precipChance}% chance of rain${stormClause}, high ${w.high}°F / low ${w.low}°F.`;
    }
  } catch (err) {
    logger.warn({ err, userName }, "[DailyBrief] Weather fetch failed");
  }

  const interestParts: string[] = [];
  if (profile?.hobbies?.length)        interestParts.push(`hobbies: ${profile.hobbies.join(", ")}`);
  if (profile?.musicGenres?.length)    interestParts.push(`music genres: ${profile.musicGenres.join(", ")}`);
  if (profile?.favoriteArtists?.length) interestParts.push(`favorite artists: ${profile.favoriteArtists.join(", ")}`);
  if (profile?.sportsTeams)            interestParts.push(`sports teams: ${profile.sportsTeams}`);
  const interestsLine = interestParts.length > 0 ? interestParts.join("; ") : "no specific interests on file";

  const restaurantsBlock = formatRestaurantsForContext(restaurants);

  // Aspirational goals are deliberately excluded from the daily brief — they
  // aren't being actively worked, so "next steps" framing doesn't fit them.
  const activeGoals = goals.filter((g) => g.status === "active");
  const goalsLine = activeGoals.length > 0
    ? activeGoals.map((g) => {
        const incompleteSteps = g.steps.filter((s) => !s.completed_at);
        const stepsText = incompleteSteps.length > 0
          ? incompleteSteps.map((s) => s.step_text).join("; ")
          : "no open steps";
        const desc = g.description ? ` — ${g.description}` : "";
        return `"${g.title}"${desc} (next steps: ${stepsText})`;
      }).join(" | ")
    : "no active goals";

  const memoriesBlock = formatMemoriesForContext(memories);
  const atticActivityBlock = atticActivity.length > 0
    ? atticActivity.slice(0, 20).map((it) => `- (${it.context}, ${recencyLabel(it.occurredAt)}) ${it.content}`).join("\n")
    : "None on file.";
  const stoicLine = stoic ? `"${stoic.quote}" — ${stoic.author} (${stoic.source})` : "none available today";

  const recentBriefingsBlock = recentBriefings.length > 0
    ? recentBriefings.map((t, i) => `[Briefing from ${i === 0 ? "yesterday" : i + 1 + " days ago"}]\n${t}`).join("\n\n")
    : "None on file — this is either the first briefing or none were saved recently.";

  const recentDiscoveryPicksBlock = recentDiscoveryPicks.length > 0
    ? recentDiscoveryPicks.join("\n")
    : "None on file — this is either the first briefing or none were saved recently.";

  const today = new Date().toLocaleDateString("en-US", {
    weekday: "long", year: "numeric", month: "long", day: "numeric",
  });
  // For SEARCH 2's sports freshness cutoff — computed here rather than left
  // to the model's own date arithmetic, since getting this wrong is exactly
  // how a Saturday-night score ended up in a Monday-morning briefing before.
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toLocaleDateString("en-US", {
    timeZone: tz, weekday: "long", year: "numeric", month: "long", day: "numeric",
  });
  const localWeekday = new Date().toLocaleDateString("en-US", { timeZone: tz, weekday: "short" });
  const includeMarkets = localWeekday !== "Sat" && localWeekday !== "Sun";

  const block =
`Today's date: ${today}
This person's "yesterday" (the ONLY date a sports score may be reported from — see SEARCH 2): ${yesterday}
Name: ${name}
City: ${city}
VERIFIED WEATHER DATA for ${city} (use exactly this — do not search for or guess weather): ${weatherLine}
VERIFIED TO-DOS for today (use exactly this list — do not search for, invent, or add to it):
${todosBlock}
VERIFIED CALENDAR EVENTS for today (use exactly this list — do not search for, invent, or add to it):
${calendarBlock}
Interests: ${interestsLine}
Active goals: ${goalsLine}
${restaurantsBlock}
Recent context: ${memoriesBlock || "no recent conversation memories"}
Attic / life-capture / chat activity from the last 30 days (raw, across sources — Daily Discovery's real material, most of it never actionable enough to belong anywhere else in this briefing):
${atticActivityBlock}
Today's reflection: ${stoicLine}
RECENT BRIEFINGS (for avoiding repeats only — never read this back or reference it directly): the sports result, the weird/funny story, the Daily Discovery pick, and the news angles below were already delivered recently. Today's actual news will naturally differ since real events happened since then, but do not report the same game/score again, pick the same weird/funny story, recommend the same Daily Discovery pick again, or lean on the same angle for an interest-tied story again — if your search for a fresh weird/funny story doesn't turn up something different from what's shown here, skip that section rather than repeat it; same for Daily Discovery if you can't think of a genuinely different pick that still fits. A repeat means the same underlying event, game, or idea — reworded, re-dated, or told with different specific details is still the same repeat if it's the same real thing underneath, not a fresh one just because the sentence looks different from what's shown below.
${recentBriefingsBlock}

RECENT DAILY DISCOVERY PICKS — last 14 days, most recent first (this is the exact title/category sent on each of these dates; check this list specifically before writing today's pick, in addition to the fuller RECENT BRIEFINGS above):
${recentDiscoveryPicksBlock}`;

  return { block, includeMarkets };
}

async function callDailyBriefViaClaude(input: string, userName: string): Promise<string | null> {
  try {
    const resp = await anthropic.messages.create({
      model:      MODEL_SONNET,
      // Was 4000 — confirmed live that's tight even for one clean draft of
      // this briefing (5 detailed news items at 2-4 sentences each, markets,
      // sports, weird story, discovery, closing reflection), and genuinely
      // insufficient on the occasions Claude drafts the whole thing more
      // than once in one response: two wasted attempts ate most of the
      // budget before the real one started, and it got cut off mid-sentence.
      max_tokens: 8000,
      tools:      [{ type: "web_search_20250305", name: "web_search" }],
      messages:   [{ role: "user", content: input }],
    });

    const searchCount = resp.content.filter((b) => b.type === "server_tool_use").length;
    logger.info({ userName, searchCount }, "[DailyBrief] Search call count for this run");

    // Confirmed live (Sept 28): the Markets section reported futures up when
    // they were actually down that morning, and there was no way to tell
    // whether that was Claude misreading a real result or a stale/mismatched
    // source, because only the search COUNT was ever logged — never the
    // query or what came back. Logging query + url/title/page_age (not
    // encrypted_content, which isn't human-readable) here so the next
    // incident like this has real evidence instead of a guess.
    resp.content.forEach((b) => {
      if (b.type === "server_tool_use" && b.name === "web_search") {
        logger.info({ userName, query: (b.input as { query?: string })?.query }, "[DailyBrief] web_search query");
      }
      if (b.type === "web_search_tool_result") {
        const content = b.content;
        const results = Array.isArray(content)
          ? content.map((r) => ({ url: r.url, title: r.title, pageAge: r.page_age }))
          : content;
        logger.info({ userName, results }, "[DailyBrief] web_search results");
      }
    });

    // web_search is a server-side tool — a single response interleaves
    // "text" blocks with server_tool_use/web_search_tool_result blocks as
    // Claude narrates between searches ("Let me check today's headlines...",
    // "Now checking scores..."). Joining every text block (the old
    // behavior) prepended that narration straight onto the real content.
    // The real final answer isn't one single text block either — confirmed
    // live that citation-bearing text comes back fragmented into many text
    // blocks (split mid-sentence at each citation boundary), all appearing
    // AFTER the last tool-use/tool-result block and never followed by
    // another one. Narration blocks only ever appear BEFORE a subsequent
    // tool call. So: find the last tool-related block, keep only the text
    // blocks after it, and join those with no separator (they're literal
    // mid-sentence continuations of one another, not separate paragraphs).
    let lastToolIdx = -1;
    resp.content.forEach((b, i) => {
      if (b.type === "server_tool_use" || b.type === "web_search_tool_result") lastToolIdx = i;
    });
    const text = resp.content
      .slice(lastToolIdx + 1)
      .filter((b) => b.type === "text")
      .map((b) => (b as { type: "text"; text: string }).text)
      .join("")
      .trim();

    if (!text) {
      logger.warn({ userName }, "[DailyBrief] Empty text from Claude");
      return null;
    }
    return injectMyLifeLink(sanitizeBriefText(text));
  } catch (err) {
    logger.warn({ err, userName }, "[DailyBrief] Claude call failed");
    return null;
  }
}

// In-flight de-dup — generateDailyBrief has no cache of its own (removed
// along with the old scheduled pre-generation pipeline), so two overlapping
// calls for the same user each run a full independent Sonnet + web_search
// generation, producing two genuinely different briefings (different top
// stories, different weird/funny pick) shown back to back. Confirmed live: this is
// reachable from a single user action — the morning-push notification's
// trigger message has no client-side "generating…" feedback, so a user who
// doesn't see anything happen yet can easily end up sending the trigger a
// second time before the first call has returned. Same in-flight-promise
// pattern as ticketmasterEventsManager.ts's _fetchInFlight.
const _inFlight = new Map<string, Promise<string | null>>();

export async function generateDailyBrief(userName: string): Promise<string | null> {
  const existing = _inFlight.get(userName);
  if (existing) {
    logger.info({ userName }, "[DailyBrief] Generation already in flight — reusing it instead of starting a second one");
    return existing;
  }

  const promise = generateDailyBriefOnce(userName).finally(() => {
    _inFlight.delete(userName);
  });
  _inFlight.set(userName, promise);
  return promise;
}

async function generateDailyBriefOnce(userName: string): Promise<string | null> {
  try {
    const { block: contextBlock, includeMarkets } = await buildDailyBriefContext(userName);

    const input = `${buildDailyBriefInstruction(includeMarkets)}\n\n${contextBlock}`;

    let text = await callDailyBriefViaClaude(input, userName);
    if (!text) {
      // One retry on outright failure (network/API error, empty response) —
      // not a "too few searches" signal like the old OpenAI path needed.
      // Claude's web_search tool reliably performs the real per-topic
      // searches this instruction asks for; verified directly against
      // OpenAI's web_search_preview tool, which does not.
      logger.warn({ userName }, "[DailyBrief] First attempt failed — retrying once");
      text = await callDailyBriefViaClaude(input, userName);
    }

    if (text) {
      saveBriefingText(userName, text).catch((err) =>
        logger.warn({ err, userName }, "[DailyBrief] Failed to save briefing text for repeat-avoidance")
      );
    }

    return text;
  } catch (err) {
    logger.warn({ err, userName }, "[DailyBrief] generateDailyBrief failed");
    return null;
  }
}

