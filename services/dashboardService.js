const json = require("./jsonService");
const vulnerabilityEngine =
    require("../engine/vulnerabilityEngine");
const marketIntelligenceEngine =
    require("../engine/marketIntelligenceEngine");
	
// ============================================================================
// EPR DASHBOARD SERVICE
// Candidate board uses the production-style race separation tier.
//
// IMPORTANT:
// - final_ratings.json is the source of EPR ratings.
// - stage2_cards.json is used for the card/race clock statistics.
// - We do NOT use arbitrary EPR/confidence thresholds to create the board.
// - Strong = production-style Strong race separation.
// - Worth Considering = production-style Moderate race separation.
// - The EPR tier/margin gate above still decides WHICH races qualify as
//   candidates at all. But the runner actually DISPLAYED for a qualifying
//   race is decided separately, by applyFrozenMarketHybrid() below: when
//   usable market intelligence exists for that race, the market favourite
//   is shown instead of the EPR #1 pick (frozen_rule "2026-MARKET-FIRST").
//   The EPR rating itself is never altered - see epr_original_pick on each
//   candidate for what EPR alone would have picked.
// ============================================================================

const TIER_STRONG_CUT = 0.50;
const TIER_MODERATE_CUT = 0.30;
const TIER_MIN_FIELD_FOR_STRONG = 5;
const TIER_MIN_ABSOLUTE_MARGIN = 1.0;


// NOT re-sorted by raw power_rating, deliberately: race.runners is already
// produced by raceEngine.js's own sort (power_rating, THEN the market-
// override swap - see js/testMarketOverrideRule.js, shipped 2026-09-17),
// so re-sorting here would silently undo that override and compute
// margin/tier (and feed Best Opportunity / vulnerabilityEngine) against a
// runner order that doesn't match what's actually being backed. FOUND LIVE
// 2026-09-19: this function previously DID both re-sort AND filter on
// `isNonRunner` (a field that doesn't exist on these objects - the real
// field is `non_runner`, used everywhere else in this codebase - so
// non-runners were never actually excluded here). Both fixed to match
// js/marginTiers.js's real, validated classifyRace exactly.
function classifyRace(runners, raceTitle) {

    const valid = (runners || [])
        .filter(r =>
            r &&
            r.non_runner !== true &&
            Number.isFinite(Number(r.power_rating))
        );

    if (valid.length < 2)
        return null;

    const top = Number(valid[0].power_rating);
    const second = Number(valid[1].power_rating);
    const last = Number(valid[valid.length - 1].power_rating);

    const margin = top - second;
    const spread = top - last;

    const relativeMargin =
        spread > 0
            ? (
                valid.length >= 3
                    ? margin / spread
                    : (top > 0 ? margin / top : 0)
            )
            : 0;

    if (margin < TIER_MIN_ABSOLUTE_MARGIN) {

        return {
            tier: "Open",
            margin,
            relativeMargin,
            runners: valid
        };
    }

    let tier = "Open";

    if (
        relativeMargin >= TIER_STRONG_CUT &&
        valid.length >= TIER_MIN_FIELD_FOR_STRONG
    ) {

        tier = "Strong";

    } else if (
        relativeMargin >= TIER_MODERATE_CUT
    ) {

        tier = "Moderate";
    }

    // Market-clarity gate - mirrors js/marginTiers.js's marketGapRatio()
    // exactly (see that file for the full validation writeup: "vulnerable"
    // markets - 2nd favourite's price <50% longer than the favourite's -
    // ran calib z=-3.16, p=0.002, replicating independently in a
    // discovery half at p=0.0009 and a validation half at p=0.0001). This
    // is a property of the field's ODDS (favourite vs 2nd favourite), not
    // of which runner the market-hybrid selection ends up publishing, so
    // it cannot disagree with the actual published pick.
    if (tier === "Strong" || tier === "Moderate") {

        const priced = valid.map(r => parseOdds(r.current_odds)).filter(v => v != null).sort((a, b) => a - b);

        if (priced.length >= 2) {
            const gapRatio = (priced[1] + 1) / (priced[0] + 1);
            if (gapRatio < 1.5) {
                return {
                    tier: "Open",
                    margin,
                    relativeMargin,
                    runners: valid,
                    downgradedFrom: tier,
                    marketVulnerable: true,
                    marketGapRatio: gapRatio
                };
            }
        }

        // Handicap gate - mirrors js/marginTiers.js exactly (see that
        // file for the full validation writeup: non-handicap + clear-
        // market picks ran near-perfect calibration in both a discovery
        // half, p=0.81, and validation half, p=0.95; handicaps stayed
        // negative even when clear, -17.6% ROI vs +3.2% for
        // non-handicaps).
        if (typeof raceTitle === "string" && /handicap|nursery/i.test(raceTitle)) {
            return {
                tier: "Open",
                margin,
                relativeMargin,
                runners: valid,
                downgradedFrom: tier,
                isHandicap: true
            };
        }
    }

    return {
        tier,
        margin,
        relativeMargin,
        runners: valid
    };
}

// Raw fraction ratio - only used to compare PRICES between runners,
// matching checklistEngine.js's parseFractionalOdds convention in the
// root repo.
function parseOdds(value) {
    if (typeof value !== "string") return null;
    const clean = value.trim().toLowerCase();
    if (clean === "evens" || clean === "evs") return 1;
    const fractionMatch = clean.match(/^(\d+)\/(\d+)$/);
    if (fractionMatch) return Number(fractionMatch[1]) / Number(fractionMatch[2]);
    const whole = Number(clean);
    return isNaN(whole) ? null : (whole > 0 ? whole : null);
}

function applyFrozenMarketHybrid(
    tierInfo,
    marketIntelligence
) {
    /*
    ============================================================================
    PRODUCTION MARKET-FIRST SELECTION

    Historical validation established that the market favourite materially
    outperforms EPR #1 across the reconstructed population.

    Production rule:

        Usable market intelligence:
            MARKET

        No usable market intelligence:
            EPR

    The EPR rating itself remains completely unchanged.

    This is deliberately simple. No margin/odds exception is retained because
    the final strategy tournament did not demonstrate that an EPR override
    reliably improves upon simply taking the market.
    ============================================================================
    */

    if (
        marketIntelligence?.available
    ) {
        return {
            decision: "MARKET",
            reason: "Market available - market-first production selection.",
            frozen_rule: "2026-MARKET-FIRST"
        };
    }

    return {
        decision: "EPR",
        reason: "No usable market intelligence - EPR fallback.",
        frozen_rule: "2026-MARKET-FIRST"
    };
}
// True when the pick's race is on today's card but the horse is no longer
// a declared runner (Sporting Life drops withdrawn horses from the list).
function isWithdrawnPick(ratings, entry, date) {
    if (withdrawnAtStart(date, entry)) return true;
    const meeting = Object.values(ratings || {}).find(m =>
        String(m?.name || "").toUpperCase() === String(entry?.course || "").toUpperCase());
    const race = meeting?.races?.find(r => r.time === entry?.time);
    if (!race?.runners?.length) return false;
    return !race.runners.some(r => r && r.non_runner !== true &&
        String(r.name || "").toUpperCase() === String(entry?.horse || "").toUpperCase());
}

// A horse withdrawn at the start is still on the card (the card is frozen at
// the off), so the check above can't see it. Found 2026-12-14: NAP QUAVISTE
// (Plumpton 12:30) was withdrawn minutes before the off; the results feed
// settled it void, but the NAP box showed it as running with no result all
// afternoon. A full result lists everyone who ran (finishers and fallers/
// pulled up), so a horse in neither list did not run.
function withdrawnAtStart(date, entry) {
    if (!date || !entry?.horse) return false;
    const norm = s => String(s || "").toUpperCase().replace(/\s*\([A-Z]{2,3}\)\s*$/, "").replace(/[^A-Z0-9]/g, "");
    try {
        const feed = json.load("results_feed.json");
        const day = (feed.days || []).find(d => d.date === date);
        const race = day?.races?.find(r => norm(r.course) === norm(entry.course) && r.time === entry.time);
        if (!race || race.fullField !== true || !(race.finishers || []).length) return false;
        const h = norm(entry.horse);
        return ![...(race.finishers || []), ...(race.nonFinishers || [])].some(f => norm(f.name) === h);
    } catch { return false; }
}

// True when the leg's whole meeting has gone from today's card - dropAbandoned.js
// removes a meeting abandoned after the 09:00 lock (2026-10-26: Wexford
// waterlogged, HARTFORD still showed as a live Strong leg with no warning).
// Same-day card only, so a list/card date mismatch around midnight can't
// flag every leg.
function isAbandonedLeg(ratings, list, entry) {
    const meetings = Object.values(ratings || {}).filter(Boolean);
    if (!meetings.length || !list?.date || meetings[0].date !== list.date) return false;
    const m = meetings.find(x => String(x?.name || "").toUpperCase() === String(entry?.course || "").toUpperCase());
    // 24 Dec: or just the leg's own race abandoned (js/dropAbandoned.js keeps it with race.abandoned = true).
    return !m || !!(m.races || []).find(r => r?.time === entry?.time)?.abandoned;
}

// The Daily Double is locked at 09:00 (provisional before that), but prices
// keep moving, so a leg's race can drop to Open (VOID BET on the race page)
// and the NAP can be withdrawn. Found 2026-10-18: the overnight Daily Single
// showed EDELAK as "NAP · Moderate" while the NAP box said NO QUALIFIED NAP
// and the race page said VOID BET. Report the race's tier now, and whether
// the leg is still the live NAP, so the page can say so.
function legNow(ratings, nap, entry) {
    const meeting = Object.values(ratings || {}).find(m =>
        String(m?.name || "").toUpperCase() === String(entry?.course || "").toUpperCase());
    const race = meeting?.races?.find(r => r.time === entry?.time);
    // Rating order, as the race page's VOID BET watermark uses (dashboard.js
    // sorts by elite.rating = power_rating) - in override order a favourite
    // promoted above a higher-rated horse gives a negative margin, so the
    // leg read "Now VOID BET" while the race page showed it Moderate (daily
    // code review 2026-10-19). Declared runners only, as the race page and
    // every other classifyRace caller - a withdrawn top-rated horse used to
    // set the margin (2026-10-20).
    const byRating = (race?.runners || []).filter(r => r && r.non_runner !== true)
        .sort((a, b) => Number(b?.power_rating) - Number(a?.power_rating));
    const nowTier = byRating.length
        ? (classifyRace(byRating, race.display_title)?.tier || "Open")
        : null;
    // The race page's "Our Pick" (raceService officialPickId: first declared
    // runner in final order). Found 2026-10-22: the 09:00 Daily Single was
    // HAPPY LOVE, the market then made IMPERIALISM favourite, so the race page
    // said Our Pick IMPERIALISM (which won) with nothing on the home page
    // saying the pick had changed.
    const nowPick = require("./ourPick").ourPick(race)?.name || null;   // value pick first (2026-11-04)
    const napNow = !!(nap?.active &&
        String(nap.name || "").toUpperCase() === String(entry?.horse || "").toUpperCase() &&
        String(nap.meeting || "").toUpperCase() === String(entry?.course || "").toUpperCase());
    // Jockey silks on the home page's Daily Double (user 2026-11-05).
    const silk = (race?.runners || []).find(r =>
        String(r?.name || "").toUpperCase() === String(entry?.horse || "").toUpperCase())?.silk_url || null;
    return { nowTier, napNow, nowPick, silk };
}

// The NAP box's state now (user 2026-11-05): withdrawn, meeting abandoned,
// NO BET (the same rule as a Daily Double leg - a value NAP is never NO BET),
// and once its race has a result, how it finished (json/results_feed.json,
// rebuilt every odds refresh).
function napNow(ratings, nap, list) {
    if (!nap?.active || !nap.name) return null;
    const entry = { course: nap.meeting, time: nap.time, horse: nap.name };
    const up = s => String(s || "").toUpperCase();
    const nonRunner = isWithdrawnPick(ratings, entry, nap.date);
    const abandoned = !!list && isAbandonedLeg(ratings, list, entry);
    const { nowTier, nowPick } = legNow(ratings, null, entry);
    const noBet = !nonRunner && !abandoned && !shortlistProvisional(list) && nap.tier !== "Value" &&
        ((nowPick && up(nowPick) !== up(nap.name)) || nowTier === "Open");
    const result = raceResult(nap.date, nap.meeting, nap.time, nap.name);
    return { nonRunner, abandoned, noBet, nowPick, nowTier, result };
}

// How a horse finished, once its race is in json/results_feed.json (rebuilt
// every odds refresh): {position, odds, runners, winner, winnerOdds}, position
// 0 with a reason for a faller/pulled up, null before the race. Used by the
// NAP box and each Daily Double leg (user 2026-11-05).
function raceResult(date, course, time, horse) {
    const up = s => String(s || "").toUpperCase();
    try {
        const feed = json.load("results_feed.json");
        const day = (feed.days || []).find(d => d.date === date);
        const race = day?.races?.find(r => up(r.course) === up(course) && r.time === time);
        if (!race) return null;
        const fin = (race.finishers || []).find(f => up(f.name) === up(horse));
        const out = (race.nonFinishers || []).find(f => up(f.name) === up(horse));
        const winner = { winner: race.winner || null, winnerOdds: race.winnerOdds || null };
        // race.runners is the card at the off, so a horse withdrawn at the start
        // still counts in it (22 of 489 races: "4th of 12" when 11 ran). A full
        // result has everyone who actually ran.
        const ran = race.fullField ? (race.finishers || []).length + (race.nonFinishers || []).length : race.runners;
        if (fin) return { position: Number(fin.position), odds: fin.odds || null, runners: ran || null, ...winner };
        if (out) return { position: 0, reason: out.reason || null, ...winner };
        return null;
    } catch { return null; }
}

// Is the Daily Double still the overnight build, before the 09:00 lock?
// (2026-10-25: before 09:00 the home page compared the overnight list with
// live prices and said "Market has moved since 09:00 ... no bet".) Uses the
// list's builtAt (UK hour); older files without it fall back to the clock.
function shortlistProvisional(list, now = new Date()) {
    const ukHour = d => Number(d.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }));
    const ukDate = d => d.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
    if (!list?.date || list.date !== ukDate(now)) return false;
    const built = list.builtAt ? new Date(list.builtAt) : null;
    if (built && !isNaN(built)) return ukDate(built) === list.date ? ukHour(built) < 9 : true;
    return ukHour(now) < 9;
}

function makeCandidate(
    meetingId,
    meeting,
    race,
    raceIndex,
    top,
    tierInfo,
    vulnerability,
    marketIntelligence
) {

    const marketHybrid =
        applyFrozenMarketHybrid(
            tierInfo,
            marketIntelligence
        );

    let selectedRunner = top;
    let selectionSource = "EPR";

    /*
    ========================================================================
    PRODUCTION HYBRID SELECTION

    The EPR rating remains untouched.

    The frozen market rule determines the actionable runner.

    If MARKET is selected, locate the actual market favourite in the
    production runner set and use that runner for the displayed selection.
    ========================================================================
    */

    if (
        marketHybrid.decision === "MARKET" &&
        marketIntelligence?.available
    ) {

        const marketName =
            String(
                marketIntelligence?.market?.favourite || ""
            )
                .trim()
                .toUpperCase();

        const marketRunner =
            tierInfo.runners.find(
                runner =>
                    String(
                        runner?.name || ""
                    )
                        .trim()
                        .toUpperCase() === marketName
            );

        if (marketRunner) {

            selectedRunner =
                marketRunner;

            selectionSource =
                "MARKET";
        }
    }

    // Trainer hot/cold form gate - checked here, after selectedRunner is
    // finalized (EPR pick or market-hybrid override, whichever won above),
    // not on the earlier pre-override `top` param - same reasoning as
    // generateDailyShortlist.js. See js/a1ratings_v3.js for the full
    // validation writeup. Returning null signals the caller to skip this
    // candidate entirely.
    if (selectedRunner.trainer_trend === "cold") {
        return null;
    }

    return {

        name:
            selectedRunner.name || "-",

        horse:
            selectedRunner.name || "-",

        meeting:
            meeting.name || "-",

        course:
            meeting.name || "-",

        race:
            race.time || "",

        raceTime:
            race.time || "",

        meetingId,

        raceIndex,

        silkUrl:
            selectedRunner.silk_url ||
            selectedRunner.silkUrl ||
            null,

        silk_url:
            selectedRunner.silk_url ||
            selectedRunner.silkUrl ||
            null,

        power_rating:
            Number(
                selectedRunner.power_rating
            ),

        rating:
            Number(
                selectedRunner.power_rating
            ),

        confidence:
            Number.isFinite(
                Number(selectedRunner.confidence)
            )
                ? Number(selectedRunner.confidence)
                : null,

        confidence_grade:
            selectedRunner.confidence_grade ||
            null,

        gap:
            Number(
                tierInfo.margin.toFixed(1)
            ),

        relativeMargin:
            Number(
                tierInfo.relativeMargin.toFixed(3)
            ),

        fieldSize:
            tierInfo.runners.length,

        odds:
            selectedRunner.current_odds ??
            selectedRunner.odds ??
            null,

        form:
            selectedRunner.form ||
            null,

        rating_breakdown:
            selectedRunner.rating_breakdown ||
            null,

        engine_details:
            selectedRunner.engine_details ||
            null,

        vulnerability,

        market_intelligence:
            marketIntelligence,

        market_hybrid:
            marketHybrid,

        /*
        EPR #1 is preserved independently so we can see exactly what
        caused the production selection to change.
        */

        epr_original_pick: {
            horse:
                top.name || "-",

            rating:
                Number(top.power_rating),

            odds:
                top.current_odds ??
                top.odds ??
                null
        },

        selection_source:
            selectionSource,

        tier:
            tierInfo.tier,

        candidateType:
            tierInfo.tier === "Strong"
                ? "STRONG"
                : "WORTH CONSIDERING",

        label:
            selectionSource === "MARKET"
                ? "MARKET SELECTION"
                : (
                    tierInfo.tier === "Strong"
                        ? "STRONG CANDIDATE"
                        : "WORTH CONSIDERING"
                )
    };
}

function getDashboard() {

    // Found 2026-09-27: these 4 core files were loaded with no
    // try/catch, unlike shortlist.json/yesterday-results.json right
    // below - jsonService.load() throws if a file is missing, so any
    // one of these being absent or mid-sync (robocopy-based, so a
    // request landing in that timing gap is possible) crashed the
    // entire /api/dashboard response instead of degrading gracefully,
    // the way the rest of this function already treats missing data
    // (e.g. `Object.values(daily || {})` right below already assumes
    // daily could be falsy).
    let daily = null;
    try {
        daily = json.load("daily_data.json");
    } catch (err) {
        daily = null;
    }

    let ratings = null;
    try {
        ratings = json.load("final_ratings.json");
    } catch (err) {
        ratings = null;
    }

    let nap = null;
    try {
        nap = json.load("nap_spotlight.json");
    } catch (err) {
        nap = null;
    }

    let cards = null;
    try {
        cards = json.load("stage2_cards.json");
    } catch (err) {
        cards = null;
    }


    let meetings = 0;
    let races = 0;
    let runners = 0;

    let raceCardDate = null;
    let bestOpportunity = null;

    let dailyDoubleData = null;
    try {
        dailyDoubleData = json.load("shortlist.json");
    } catch (err) {
        dailyDoubleData = null;
    }

	// ADD alongside the existing dailyDoubleData block
	let yesterdayResultsData = null;
	try {
		yesterdayResultsData = json.load("yesterday-results.json");
	} catch (err) {
		yesterdayResultsData = null;
	}

    // ------------------------------------------------------------------------
    // DATE
    // ------------------------------------------------------------------------

    for (const meeting of Object.values(daily || {})) {

        const date =
            meeting?.meeting_summary?.date;

        if (date) {

            raceCardDate = date;
            break;
        }
    }


    // ------------------------------------------------------------------------
    // CARD STATISTICS / RACE TIMES
    // ------------------------------------------------------------------------

    meetings =
        Object.keys(cards || {}).length;

    const raceTimes = [];

	for (const [meetingId, meeting] of Object.entries(cards || {})) {

		if (!Array.isArray(meeting?.races))
			continue;

		races += meeting.races.length;

		meeting.races.forEach((race, raceIndex) => {

			if (!Array.isArray(race?.runners))
				return;

			runners += race.runners.length;

			raceTimes.push({

				course:
					meeting.name || "",

				time:
					race.time || "",

				meetingId,

				raceIndex
			});
		});
	}


    // ------------------------------------------------------------------------
    // BEST OPPORTUNITY
    // ------------------------------------------------------------------------

 // ------------------------------------------------------------------------
// BEST OPPORTUNITY
//
// IMPORTANT:
// Best Opportunity must ONLY come from a race that is actually
// considered a valid betting opportunity.
//
// Do NOT simply select the highest EPR on the card.
// A high-rated horse in a VOID/OPEN race must never become
// the dashboard Best Opportunity.
// ------------------------------------------------------------------------

for (
    const [meetingId, meeting]
    of Object.entries(ratings || {})
) {

    if (!Array.isArray(meeting?.races))
        continue;

    meeting.races.forEach(
        (race, raceIndex) => {

            if (!Array.isArray(race?.runners))
                return;

            // A race that has already gone off is no longer an
            // opportunity (found 2026-09-30: Best Opportunity could point
            // at a finished race late in the day). Card times are UTC.
            const offMs = Date.parse(`${meeting.date}T${race.time}:00Z`);
            if (Number.isFinite(offMs) && Date.now() >= offMs)
                return;

            const tierInfo =
                classifyRace(race.runners, race.display_title);

            if (!tierInfo)
                return;

            // ------------------------------------------------------------
            // VOID / OPEN races are not betting opportunities.
            //
            // Strong candidates require a minimum 10-point absolute gap.
            // Keep Best Opportunity aligned with that production rule.
            // ------------------------------------------------------------

            if (
                tierInfo.tier !== "Strong" ||
                tierInfo.margin < 10
            ) {
                return;
            }

            const top =
                tierInfo.runners[0];

            if (!top)
                return;

            // Trainer hot/cold form gate - see js/a1ratings_v3.js for the
            // full validation writeup. No market-hybrid override in this
            // block, so top is already the final pick being evaluated here.
            if (top.trainer_trend === "cold")
                return;

            const marketIntelligence =
                marketIntelligenceEngine.analyseRace(
                    tierInfo.runners
                );
				
            const rating =
                Number(top.power_rating);

            if (!Number.isFinite(rating))
                return;

            const opportunityRelativeMargin =
                Number(
                    tierInfo.relativeMargin
                );

            // typeof-checked, not a bare Number(), to avoid a silent
            // Number(undefined) === NaN (any comparison with NaN is
            // false, so this tie-break level would just never fire,
            // not crash - found 2026-09-27, matches the ?? 0 fallback
            // convention already used for this field elsewhere, e.g.
            // js/a1selections.js).
            const opportunityConfidence =
                typeof top.confidence === "number"
                    ? top.confidence
                    : 0;

            const shouldReplaceBestOpportunity =
                !bestOpportunity ||
                opportunityRelativeMargin >
                    Number(bestOpportunity.relativeMargin) ||
                (
                    opportunityRelativeMargin ===
                        Number(bestOpportunity.relativeMargin) &&
                    rating >
                        Number(bestOpportunity.rating)
                ) ||
                (
                    opportunityRelativeMargin ===
                        Number(bestOpportunity.relativeMargin) &&
                    rating ===
                        Number(bestOpportunity.rating) &&
                    opportunityConfidence >
                        Number(bestOpportunity.confidence)
                );

            if (shouldReplaceBestOpportunity) {

                bestOpportunity = {

                    horse:
                        top.name,

                    rating,

                    confidence:
                        opportunityConfidence,

                    course:
                        meeting.name,

                    raceTime:
                        race.time,

                    silkUrl:
                        top.silk_url ||
                        null,

                    meetingId,

                    raceIndex,

                    gap:
                        Number(
                            tierInfo.margin.toFixed(1)
                        ),

                    relativeMargin:
                        Number(
                            tierInfo.relativeMargin.toFixed(3)
                        ),

					fieldSize:
							tierInfo.runners.length,

						market_intelligence:
							marketIntelligence
					};
            }

        }
    );
}

    // ------------------------------------------------------------------------
    // TODAY'S BETTING CANDIDATES
    //
    // ONE candidate per race:
    // the highest EPR runner.
    //
    // Strong      -> primary candidate
    // Moderate    -> Worth Considering
    // Open        -> omitted
    // ------------------------------------------------------------------------

    const strongCandidates = [];
    const worthConsidering = [];


    for (
        const [meetingId, meeting]
        of Object.entries(ratings || {})
    ) {

        if (!Array.isArray(meeting?.races))
            continue;


        meeting.races.forEach(
            (race, raceIndex) => {

                if (!Array.isArray(race?.runners))
                    return;

                // Races still to run only (2026-10-03) - same rule as Best
                // Opportunity above (30 Sep). These lists feed the side
                // board's MARKET SELECTION entries, which otherwise kept
                // offering races that had already finished.
                const candidateOffMs = Date.parse(`${meeting.date}T${race.time}:00Z`);
                if (Number.isFinite(candidateOffMs) && Date.now() >= candidateOffMs)
                    return;


                const tierInfo =
                    classifyRace(race.runners, race.display_title);

                if (!tierInfo)
                    return;


                const top =
                    tierInfo.runners[0];

				const vulnerability =
					vulnerabilityEngine.calculateVulnerability(
						tierInfo.runners
					);
					
				const marketIntelligence =
					marketIntelligenceEngine.analyseRace(
						tierInfo.runners
					);
	
			if (tierInfo.tier === "Strong") {
				if (tierInfo.margin >= 10) {

					const candidate = makeCandidate(
						meetingId,
						meeting,
						race,
						raceIndex,
						top,
						tierInfo,
						vulnerability,
						marketIntelligence
					);

					if (candidate) strongCandidates.push(candidate);
				}
			} else if (tierInfo.tier === "Moderate") {

					const candidate = makeCandidate(
						meetingId,
						meeting,
						race,
						raceIndex,
						top,
						tierInfo,
						vulnerability,
						marketIntelligence
					);

					if (candidate) worthConsidering.push(candidate);
                }
            }
        );
    }


    // ------------------------------------------------------------------------
    // SORT
    // ------------------------------------------------------------------------

    strongCandidates.sort(
        (a, b) =>
            b.relativeMargin - a.relativeMargin ||
            b.power_rating - a.power_rating ||
            b.confidence - a.confidence
    );


    worthConsidering.sort(
        (a, b) =>
            b.relativeMargin - a.relativeMargin ||
            b.power_rating - a.power_rating ||
            b.confidence - a.confidence
    );


    // ------------------------------------------------------------------------
    // RETURN
    // ------------------------------------------------------------------------

    return {

        success: true,

        dashboard: {

            daily,

            nap: nap ? { ...nap, now: napNow(ratings, nap, dailyDoubleData) } : nap,

            // Flag a locked Daily Double horse that has since been withdrawn
            // (2026-10-03): the list is locked in the morning, and 3 of 134
            // shortlist picks so far were not running at the off - the page
            // showed them as the day's bet with no warning.
            dailyDouble:

			(dailyDoubleData?.dailyDouble || []).map(e => ({
				...e,
				nonRunner: isWithdrawnPick(ratings, e, dailyDoubleData?.date),
				abandoned: isAbandonedLeg(ratings, dailyDoubleData, e),
				...legNow(ratings, nap, e),
				provisional: shortlistProvisional(dailyDoubleData),
				result: raceResult(dailyDoubleData?.date, e.course, e.time, e.horse)
			})),

			dailyDoublePickMode:

			dailyDoubleData?.pickMode || null,

			yesterdayResults:
    
			yesterdayResultsData,
	
            bestOpportunity,

            strongCandidates,

            worthConsidering,

            raceTimes,

            raceCardDate,

            statistics: {

                meetings,

                races,

                runners
            }
        }
    };
}


module.exports = {

    getDashboard,

    // exported for js/alignmentCheck.js
    classifyRace,

    // exported for api/glance.js (form guide labels a no-bet leg too)
    legNow,
    napNow,
    isAbandonedLeg,
    shortlistProvisional

};


