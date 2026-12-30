// backend/api/checkResults.js
//
// Sweeps ALL of today's finished races (not just one, unlike
// checkOdds.js) - reuses the exact same fetch/parse logic already
// proven in the local a1results.js. Compares each finished race's
// real result against our own top pick (from final_ratings.json),
// and maintains a running daily tally in Redis.
//
// Triggered from the DASHBOARD page (not individual race pages),
// since results tracking needs to sweep the whole day, not one race.

const axios = require("axios");
const cheerio = require("cheerio");
const { Redis } = require("@upstash/redis");
const json = require("../services/jsonService");

const redis = (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN)
    ? Redis.fromEnv()
    : null;

const RESULTS_URL = "https://www.sportinglife.com/racing/results";
const CHECK_FRESHNESS_MINUTES = 5;


/*
 * Standard UK/IRE each-way place terms by declared runners
 * (2026-09-30 - "placed" used to mean top 3 in any field, so 3rd of 5
 * counted as a place when no bookmaker would pay it):
 *   1-4 runners: win only, 5-7: 2 places, 8-15: 3,
 *   16+: 4 in a handicap, otherwise 3.
 * Mirrored in js/placeTerms.js (root pipeline) - keep the two in step.
 */
function placesForField(runners, raceTitle) {
    if (!Number.isFinite(runners) || runners <= 0) return 3;
    if (runners <= 4) return 1;
    if (runners <= 7) return 2;
    if (runners <= 15) return 3;
    return /handicap|nursery/i.test(String(raceTitle || "")) ? 4 : 3;
}

function getSlug(name) {
    return String(name).replace(/[^a-z0-9\s]/gi, "").replace(/\s+/g, "-").toLowerCase();
}

/*
 * The results LISTING page (fetchTodaysResults below) only ever
 * returns "top_horses" - a truncated list of the first 2-3
 * finishers. A horse that genuinely finished 3rd is sometimes just
 * absent from that list (SportingLife shows 2 for some races, 3 for
 * others), which silently misclassifies a real placed finish as
 * "unplaced" - confirmed 2026-09-24 with Newmarket 12:15, Code Of
 * Honour (genuine 3rd, listing only carried the top 2).
 *
 * js/a1results.js hit this exact issue in August and fixed it by
 * fetching each race's own detail page, which carries a full
 * "rides" array with every runner's true finish_position. This is
 * that same fix, ported here. Unlike a1results.js's backfill sweep
 * (90+ races, sequential, no time budget), this only ever runs for
 * races that are BOTH new this check cycle AND ones we have a
 * prediction for - normally 0-3 per invocation - so it stays well
 * inside this endpoint's 15s maxDuration without needing a retry
 * delay. Falls back to the truncated top_horses list on any failure.
 */
async function fetchFullField(date, courseName, raceId, slug) {

    const url = `${RESULTS_URL}/${date}/${getSlug(courseName)}/${raceId}/${slug || "race"}`;

    try {

        const response = await axios.get(url, {
            timeout: 8000,
            headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
        });

        const $ = cheerio.load(response.data);
        const script = $("#__NEXT_DATA__");

        if (!script.length) {
            return null;
        }

        const data = JSON.parse(script.html());
        const race = data?.props?.pageProps?.race;

        if (!Array.isArray(race?.rides)) {
            return null;
        }

        // Starting price and casualty reason too, as js/a1results.js maps them:
        // the race card's result banner, finish pills and PU/F pills read
        // odds / casualtyReason, which this used to drop (always blank).
        // Non-finishers have no finish_position, so keep them by reason.
        const placings = race.rides
            .map(ride => ({
                name: ride.horse?.name,
                position: ride.finish_position,
                odds: ride.betting?.current_odds || null,
                casualtyReason: ride.casualty?.reason || null
            }))
            .filter(p => p.name && (p.position || p.casualtyReason));

        // Horses that actually ran (as js/a1results.js counts them), for
        // place terms: a late withdrawal is never flagged on our card.
        placings.starters = race.rides.filter(ride => ride.ride_status === "RUNNER").length;

        return placings;

    } catch {

        return null;

    }

}

/*
 * Normalise horse names before comparing them.
 *
 * This protects the live tracker against harmless formatting
 * differences between our prediction data and Sporting Life.
 *
 * Examples:
 *   "LILY PINK"       -> "LILYPINK"
 *   " Lily  Pink "    -> "LILYPINK"
 *   "LILY-PINK"       -> "LILYPINK"
 */
function normaliseHorseName(name) {

    return String(name || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");

}

/*
 * £1 on our pick in every finished race at the bookmakers' starting price
 * (user 2026-11-19 "yes do both": a 50% day is not a profitable day when the
 * picks are mostly short-priced favourites). A winner returns its SP; a pick
 * that ran and lost costs £1; a race where our pick is not among the runners
 * (non-runner) is left out. { races, pl } or null when nothing has finished.
 */
function pickReturn(details) {
    const dec = o => { if (!o) return null; if (/ev/i.test(o)) return 2; const [a, b] = String(o).split("/").map(Number); return b ? a / b + 1 : null; };
    let races = 0, pl = 0;
    for (const d of details || []) {
        if (d.outcome === "won") {
            const w = (d.finishers || d.actualTop || []).find(p => Number(p.position) === 1);
            const sp = dec(w?.odds);
            if (!sp) continue;
            races++; pl += sp - 1;
        } else if (d.ourPickPosition != null || (d.nonFinishers || []).some(n => normaliseHorseName(n.name) === normaliseHorseName(d.ourPick))) {
            races++; pl -= 1;
        }
    }
    return races ? { races, pl: +pl.toFixed(2) } : null;
}

async function fetchTodaysResults() {

    const response = await axios.get(RESULTS_URL, {
        timeout: 8000,
        headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
        }
    });

    const $ = cheerio.load(response.data);
    const script = $("#__NEXT_DATA__");

    if (!script.length) {
        return null;
    }

    const data = JSON.parse(script.html());
    const meetings = data?.props?.pageProps?.meetings || [];

    const output = {};

    for (const meeting of meetings) {

        const courseName = meeting.meeting_summary?.course?.name;
        const date = meeting.meeting_summary?.date;

        if (!courseName || !date) {
            continue;
        }

        const races = (meeting.races || [])
            .filter(r => r.race_stage === "WEIGHEDIN")
            .map(r => ({
                time: r.time,
                raceId: r.race_summary_reference?.id || null,
                slug: r.race_slug || null,
                // Truncated fallback - see fetchFullField above for why
                // the main loop prefers a per-race detail fetch first.
                topHorses: (r.top_horses || []).map(h => ({
                    name: h.name,
                    position: h.position,
                    odds: h.odds || null
                }))
            }));

        if (!races.length) {
            continue;
        }

        if (!output[courseName]) {
            output[courseName] = {
                date,
                races: []
            };
        }

        output[courseName].races.push(...races);

    }

    return output;

}

/*
 * A race is scored once, often just after the weigh-in, when Sporting Life's page can still lack horses it adds later:
 * AIRE SPRAY (fell) and LA ZOUBIDA (brought down), Haydock 12:15 on 30 Dec 2026, had no label on the race page, and
 * LOVELY HURLING's fall on 27 Dec was left out of the return on our picks. js/a1results.js keeps re-reading such races,
 * so the lists shown come from its feed once it holds the full result (fullField also lets the race page say which
 * horses did not run). Display only: the stored tally and every outcome stay as scored.
 */
function completeDetails(details, date) {
    let day = null;
    try { day = (json.load("results_feed.json")?.days || []).find(d => d.date === date); } catch { /* shown as scored */ }
    if (!day || !Array.isArray(details)) return details;
    return details.map(d => {
        const f = (day.races || []).find(r => r.time === d.time && normaliseHorseName(r.course) === normaliseHorseName(d.course));
        if (!f || f.fullField !== true || !f.finishers?.length) return d;
        if (normaliseHorseName(f.winner) !== normaliseHorseName(d.actualWinner)) return d;
        return { ...d, finishers: f.finishers, nonFinishers: f.nonFinishers || [], fullField: true };
    });
}

function loadPredictions() {

    try {

        return {
            predictions: json.load("final_ratings.json"),
            loaded: true
        };

    } catch (err) {

        return {
            predictions: {},
            loaded: false,
            error: err.message
        };

    }

}

module.exports = async (req, res) => {

    try {

        /*
         * Local development normally has no Redis connection.
         * Do not attempt live result tracking locally.
         */
        if (!redis) {

            return res.json({
                success: true,
                fresh: false,
                note: "Redis not configured (expected in local dev) - live results tracking only runs on the deployed site.",
                racesChecked: 0,
                topPickWins: 0,
                topPickPlaces: 0,
                details: [],
                yesterday: null
            });

        }

        // UK calendar date, not UTC (2026-10-03): Sporting Life's results
        // page is the UK racing day, but toISOString() is UTC, so from
        // 00:00 to 01:00 BST "today" was still the previous day - the
        // strip showed yesterday's races as today's.
        const now = Date.now();
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);
        const key = `liveResults:${today}`;

        /*
         * Yesterday's tally is still sitting in Redis under its own
         * date key (the 48-hour TTL below comfortably covers it) -
         * read-only here, never written to. Summary numbers only
         * (not the full details array) since this is just a one-line
         * comparison alongside today's live strip, not a second full
         * results feed.
         */
        // The calendar day before `today` (via midday UTC, so a 23- or
        // 25-hour clock-change day can't skip or repeat a date).
        const yesterdayDate = new Date(Date.parse(`${today}T12:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().split("T")[0];
        const yesterdayStored = await redis.get(`liveResults:${yesterdayDate}`);
        const yesterday = yesterdayStored?.racesChecked
            ? {
                date: yesterdayDate,
                racesChecked: yesterdayStored.racesChecked,
                topPickWins: yesterdayStored.topPickWins || 0,
                topPickPlaces: yesterdayStored.topPickPlaces || 0,
                pickReturn: pickReturn(completeDetails(yesterdayStored.details, yesterdayDate))
            }
            : null;

        /*
         * Avoid repeatedly fetching Sporting Life more often than
         * the configured freshness window.
         */
        const existing = await redis.get(key);

        if (
            existing?.lastChecked &&
            (now - existing.lastChecked) <
                CHECK_FRESHNESS_MINUTES * 60 * 1000
        ) {

            return res.json({
                success: true,
                fresh: false,
                ...existing,
                details: completeDetails(existing.details, today),
                pickReturn: pickReturn(completeDetails(existing.details, today)),
                yesterday
            });

        }

        const results = await fetchTodaysResults();

        /*
         * If Sporting Life cannot currently be read, preserve the
         * existing tally rather than treating anything as a failure.
         */
        if (!results) {

            return res.json({
                success: true,
                fresh: false,
                ...(existing || {
                    racesChecked: 0,
                    topPickWins: 0,
                    topPickPlaces: 0,
                    details: []
                }),
                ...(existing?.details ? { details: completeDetails(existing.details, today) } : {}),
                pickReturn: pickReturn(completeDetails(existing?.details, today)),
                yesterday
            });

        }

        const {
            predictions,
            loaded: predictionsLoaded,
            error: predictionsError
        } = loadPredictions();

        const tally = existing || {
            racesChecked: 0,
            topPickWins: 0,
            topPickPlaces: 0,
            checkedRaces: [],
            details: []
        };

        const alreadyChecked = new Set(
            tally.checkedRaces || []
        );

        for (const [courseName, courseResults] of Object.entries(results)) {

            for (const race of courseResults.races) {

                /*
                 * Include the date in the key so the identifier is
                 * unambiguous even if Redis data survives unexpectedly.
                 */
                const raceKey =
                    `${courseResults.date}_${courseName}_${race.time}`;

                if (alreadyChecked.has(raceKey)) {
                    continue;
                }

                if (!race.topHorses?.length) {
                    continue;
                }

                /*
                 * Find our prediction for this exact race.
                 *
                 * runners[0] is the authoritative top-rated selection
                 * because final_ratings.json is already sorted by
                 * rating - but that sort never excludes non-runners
                 * (a withdrawn horse can still carry the field's
                 * highest power_rating), so non-runners are filtered
                 * out here first, matching every other live consumer
                 * of this data (generateDailyShortlist.js,
                 * dashboardService.js, eliteSpotlight.js).
                 */
                let ourTopPick = null;
                let placesPaid = 3;
                let declared = 0;
                let raceTitle = null;

                for (const meeting of Object.values(predictions)) {

                    if (meeting.name !== courseName) {
                        continue;
                    }

                    const predRace =
                        meeting.races?.find(
                            r => r.time === race.time
                        );

                    const activeRunners =
                        predRace?.runners?.filter(
                            r => r && r.non_runner !== true
                        );

                    if (activeRunners?.length) {

                        // The race's value pick when it has one ("single
                        // Our bet", 2026-11-04), else the first declared.
                        ourTopPick =
                            require("../services/ourPick").ourPick(predRace) || activeRunners[0];

                        declared = activeRunners.length;
                        raceTitle = predRace.display_title || predRace.title;

                        placesPaid =
                            placesForField(declared, raceTitle);

                        break;

                    }

                }

                /*
                 * We had no prediction for this race.
                 * Do not count it and do not mark it as checked.
                 */
                if (!ourTopPick) {
                    continue;
                }

                /*
                 * Prefer the full field from the race's own detail
                 * page (see fetchFullField) over the listing's
                 * truncated top_horses - this only runs for races
                 * that are new this cycle AND that we have a
                 * prediction for, so it stays cheap. Falls back to
                 * the truncated list if the detail fetch fails.
                 */
                const fullField =
                    race.raceId
                        ? await fetchFullField(
                            courseResults.date,
                            courseName,
                            race.raceId,
                            race.slug
                        )
                        : null;

                const placings = fullField || race.topHorses;

                /*
                 * Place terms follow the horses that ran (2026-10-28): a
                 * horse withdrawn after the last pre-off price check is
                 * still declared on our card (Catterick 13:10 on 27 Oct:
                 * 8 declared, 7 ran - 3 places paid instead of 2). Only
                 * from a detail page that places every starter; a
                 * partial one just after the weigh-in keeps the card's.
                 */
                if (fullField?.starters > 0 &&
                    fullField.length >= fullField.starters &&
                    fullField.starters < declared) {
                    placesPaid = placesForField(fullField.starters, raceTitle);
                }

                const pickName =
                    normaliseHorseName(ourTopPick.name);

                /*
                 * Find our horse using the normalised name.
                 */
                const placing =
                    placings.find(
                        p =>
                            normaliseHorseName(p.name) ===
                            pickName
                    );

                /*
                 * Detail fetch failed and our pick isn't in the
                 * truncated top 2-3: it may still have placed (the
                 * 2026-09-24 Code Of Honour case), and once a race is
                 * marked checked it is never looked at again. Leave
                 * it unchecked so the next cycle retries the full
                 * field (2026-10-09).
                 */
                if (race.raceId && !fullField && !placing) {
                    continue;
                }

                /*
                 * Our pick missing from a detail page that places every
                 * starter was withdrawn after the last pre-off refresh -
                 * void, not a loss (2026-10-29, Bath 13:12 SPACE BOB).
                 */
                if (!placing && fullField?.starters > 0 &&
                    fullField.length >= fullField.starters) {
                    alreadyChecked.add(raceKey);
                    continue;
                }

                /*
                 * We have both a result and a prediction,
                 * so this race can now safely be counted.
                 */
                alreadyChecked.add(raceKey);

                tally.racesChecked++;

                /*
                 * Find the actual winner.
                 */
                const winner =
                    placings.find(
                        p => Number(p.position) === 1
                    );

                /*
                 * "Placed" follows standard each-way place terms for
                 * the declared field (2026-09-30, was always top 3):
                 * see placesForField.
                 */
                let outcome = "unplaced";

                if (Number(placing?.position) === 1) {

                    outcome = "won";

                    tally.topPickWins++;
                    tally.topPickPlaces++;

                } else if (
                    placing &&
                    Number(placing.position) >= 1 &&
                    Number(placing.position) <= placesPaid
                ) {

                    outcome = "placed";

                    tally.topPickPlaces++;

                }

                /*
                 * Capture the actual top three for diagnostics.
                 * This does not affect the existing dashboard.
                 *
                 * position >= 1 excludes non-finishers - SportingLife
                 * uses position: 0 (with a casualtyReason like
                 * "PulledUp"/"Fell"/"Unseated") for a horse that didn't
                 * complete the race, not "finished 0th". Without this
                 * guard a pulled-up favourite reads as a podium finish
                 * - confirmed live 2026-09-25 (Worcester 14:15, Premier
                 * Tenor pulled up, would have shown as "placed").
                 */
                const actualTopThree =
                    placings
                        .filter(p => Number(p.position) >= 1 && Number(p.position) <= 3)
                        .sort(
                            (a, b) =>
                                Number(a.position) -
                                Number(b.position)
                        )
                        .map(p => p.name)
                        .filter(Boolean);

                /*
                 * Keep all existing fields used by dashboard.js
                 * and verifyDeployment.js.
                 *
                 * New fields:
                 *   ourPickPosition
                 *   actualTopThree
                 */
                // Every finisher with starting price, and non-finishers with the reason
                // (PulledUp / Fell / ...), for the race-card finishing order (2026-10-11).
                const finishers = placings
                    .filter(p => Number(p.position) >= 1)
                    .sort((x, y) => Number(x.position) - Number(y.position))
                    .map(p => ({ position: Number(p.position), name: p.name, odds: p.odds ?? null }));
                const nonFinishers = placings
                    .filter(p => !(Number(p.position) >= 1) && p.casualtyReason)
                    .map(p => ({ name: p.name, reason: p.casualtyReason }));

                // Top four with starting prices, for the race-card result banner (2026-10-11).
                const actualTop = placings
                    .filter(p => Number(p.position) >= 1 && Number(p.position) <= 4)
                    .sort((a, b) => Number(a.position) - Number(b.position))
                    .map(p => ({ position: Number(p.position), name: p.name, odds: p.odds ?? null }));

                tally.details.push({

                    course: courseName,
                    time: race.time,

                    ourPick:
                        ourTopPick.name,

                    ourPickPosition:
                        placing?.position ?? null,

                    outcome,

                    actualWinner:
                        winner?.name || null,

                    actualTopThree,

                    actualTop,

                    finishers,

                    nonFinishers

                });

            }

        }

        tally.checkedRaces =
            [...alreadyChecked];

        tally.lastChecked = now;

        /*
         * Keep the details list from growing unbounded across a long
         * day, but above any real card: 50 cut off the first races on
         * 12 of 98 archived days (up to 62 races, 15 Aug), and those
         * races' cards lost their result banner (2026-11-07).
         */
        tally.details =
            tally.details.slice(-100);

        await redis.set(
            key,
            tally,
            { ex: 172800 }
        );

        res.json({
            success: true,
            fresh: true,
            predictionsLoaded,
            predictionsError,
            ...tally,
            details: completeDetails(tally.details, today),
            pickReturn: pickReturn(completeDetails(tally.details, today)),
            yesterday
        });

    } catch (err) {

        res.status(500).json({
            success: false,
            error: err.message
        });

    }

};

module.exports.config = {
    maxDuration: 15
};