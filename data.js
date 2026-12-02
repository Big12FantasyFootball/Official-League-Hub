/*
 * Live data loader — Big 12 Fantasy Football
 *
 * Fetches espn_data.json (daily live pull) + espn_history.json (2024/2025
 * backfill) from the same GitHub Pages origin, runs them through elo.js,
 * and exposes everything on window.B12Live for the rest of the site to
 * render from. Load this AFTER elo.js:
 *
 *   <script src="elo.js"></script>
 *   <script src="data.js"></script>
 *
 * TEAM_MANAGER_MAP below maps ESPN's real teamId -> the manager's real
 * name, since ESPN's API only gives us the fantasy TEAM name (e.g. "Curse
 * of Ra"), not the person's name. A few are filled in based on obvious
 * naming patterns and the existing site copy — the rest say "TODO: verify"
 * and need you to fill them in once. This only needs to happen a single
 * time; it doesn't change week to week.
 */

const TEAM_MANAGER_MAP = {
  1:  { manager: "Nick Carullo", team: "Drake London and Friends" }, // confirmed — matches ESPN league Creator field
  2:  { manager: "Drew Sanford", team: "Flat Foot" },                 // confirmed — new for 2026; Dillon Jacobs (2024 champion) owned this slot through 2025, departed
  3:  { manager: "Jake Joyce", team: "Seal Team Nix" },              // confirmed — rebranded from "Hawk Tua" in 2024, same manager
  4:  { manager: "Josh Sweeney", team: "Josh's Scary Team" },        // full name per the site's own LEAGUE_CONFIG
  5:  { manager: "Joseph Lisa", team: "Team Lisa" },                 // full name per the site's own LEAGUE_CONFIG
  6:  { manager: "Jalen Peretz", team: "Bourne with Downs" },        // confirmed — rebranded from "Jalen's Team" in 2024, same manager
  7:  { manager: "Aidan Goss", team: "Aidan's Astounding Team" },    // confirmed — new for 2026; Timmy Hoffman owned this slot through 2025, departed
  8:  { manager: "Nick Hawkins", team: "Curse of Ra" },              // confirmed — league supervisor/namesake
  9:  { manager: "Nick Furnari", team: "Nick's Nitty Team" },        // matches the site's own LEAGUE_CONFIG
  10: { manager: "Brandon Beland", team: "Brandon's Brilliant Team" }, // confirmed — new for 2026; Braden Lord ("BLORD") owned this slot through 2025, departed
  11: { manager: "Jojo Guarnaccia", team: "Fortnite Grinder" },      // confirmed — matches existing mgr-tbl row
  12: { manager: "Ryan Dann", team: "Team Dann" },                   // full name per the site's own LEAGUE_CONFIG
};

/*
 * These names must match the manager names printed in the site's static
 * historical tables (#mgr-tbl .mn2) exactly. renderEloColumn() joins the
 * live Elo ratings onto those rows BY NAME, so a first-name-only entry
 * silently leaves that manager's Elo cell blank — and the same name is
 * what shows up in League Records and the Hawkins Cup bracket.
 */

/*
 * ESPN reassigns the same teamId slot to whoever currently owns it. A
 * changed abbreviation is a USEFUL SIGNAL but not proof by itself — teams 3
 * and 6 both looked like manager changes (abbrev changed between 2024 and
 * 2025) but were actually the same people (Jake Joyce, Jalen) rebranding
 * their team names/abbreviations. Confirmed manager changes only:
 *   team 2: DDT (2024-25) -> FFB (2026)  — new manager (Flat Foot) starting 2026, confirmed
 *   team 7: Th (2024-25) -> AAT (2026)   — new manager (Aidan Goss) starting 2026, confirmed
 *   team 10: BL (2024-25) -> BBT (2026)  — new manager (Brandon Beland) starting 2026, confirmed
 *
 * Everyone else (1, 3, 4, 5, 6, 8, 9, 11, 12) has confirmed continuous
 * 2024-2026 history under one real manager. Lesson learned: don't trust
 * the abbreviation heuristic alone — verify with the actual league before
 * resetting anyone's history.
 */
const MANAGER_START_SEASON = {
  2: 2026,
  7: 2026,
  10: 2026,
};

// Real names of the departed managers who owned these slots before the
// current occupant. Needed anywhere historical (pre-handoff) games get
// displayed with a name attached — e.g. league records — so a blowout
// Timmy Hoffman lost in 2025 doesn't get mislabeled as Aidan Goss's.
const DEPARTED_MANAGERS = {
  2: "Dillon Jacobs",
  7: "Timmy Hoffman",
  10: "Braden Lord",
};

// Season-aware name resolver: a team's real name depends on WHEN the game
// was played, not just which teamId slot it was. Use this (not a flat
// teamId -> name map) anywhere you're labeling a specific historical match.
function managerNameAt(teamId, season) {
  const handoffSeason = MANAGER_START_SEASON[teamId];
  if (handoffSeason != null && season < handoffSeason) {
    return DEPARTED_MANAGERS[teamId] || `Team ${teamId} (former manager)`;
  }
  const info = TEAM_MANAGER_MAP[teamId];
  return info ? info.manager : `Team ${teamId}`;
}

async function loadJSON(path) {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`Failed to load ${path}: HTTP ${res.status}`);
  return res.json();
}

async function loadB12Live() {
  const [liveData, historyData] = await Promise.all([
    loadJSON("espn_data.json"),
    loadJSON("espn_history.json").catch(() => ({ seasons: {} })), // ok if missing early on
  ]);

  const matches = buildMatchListFromEspnFiles(historyData, liveData);
  const { ratings, history, departedRatings, departedHistory } = computeElo(matches, {
    resetSeasons: MANAGER_START_SEASON,
    currentSeason: liveData.season, // 2026 — ensures preseason new-managers show 1500, not a predecessor's rating
  });

  // Merge everything into one convenient array, sorted by current Elo desc.
  const managers = Object.keys(TEAM_MANAGER_MAP).map((teamIdStr) => {
    const teamId = Number(teamIdStr);
    const info = TEAM_MANAGER_MAP[teamId];
    const standing = (liveData.standings || []).find((s) => s.teamId === teamId) || {};
    return {
      teamId,
      manager: info.manager,
      team: info.team,
      managerSince: MANAGER_START_SEASON[teamId] || 2024,
      departed: false,
      wins: standing.wins ?? 0,
      losses: standing.losses ?? 0,
      ties: standing.ties ?? 0,
      pointsFor: standing.pointsFor ?? 0,
      pointsAgainst: standing.pointsAgainst ?? 0,
      elo: Math.round(ratings[teamId] ?? 1500),
      eloHistory: history[teamId] || [],
    };
  });

  // Departed managers (slots that got reassigned) get their own leaderboard
  // entries too, frozen at whatever their rating was the moment they left —
  // computeElo() snapshotted this into departedRatings/departedHistory right
  // before overwriting the slot for the incoming manager. Without this,
  // Dillon Jacobs/Timmy Hoffman/Braden Lord would just vanish from the board
  // even though their 2024-25 record is real and still on file.
  const departedManagers = Object.keys(DEPARTED_MANAGERS)
    .map(Number)
    .filter((teamId) => teamId in departedRatings)
    .map((teamId) => ({
      teamId,
      manager: DEPARTED_MANAGERS[teamId],
      team: `Formerly Team ${teamId}`,
      managerSince: null,
      departed: true,
      wins: null,
      losses: null,
      ties: null,
      pointsFor: null,
      pointsAgainst: null,
      elo: Math.round(departedRatings[teamId]),
      eloHistory: departedHistory[teamId] || [],
    }));

  const allManagers = managers.concat(departedManagers);
  allManagers.sort((a, b) => b.elo - a.elo);

  window.B12Live = {
    live: liveData,
    history: historyData,
    matches,
    ratings,
    eloHistory: history,
    departedRatings,
    departedHistory,
    managers: allManagers,
    managerNameAt, // (teamId, season) -> real name, correct even for departed managers
    pulledAt: liveData.pulledAt,
    draftCompleted: liveData.draftCompleted,
  };

  document.dispatchEvent(new CustomEvent("b12live:ready", { detail: window.B12Live }));
  return window.B12Live;
}

/*
 * Adds a live "Elo" column to the existing #mgr-tbl (Historical Manager
 * Stats table). Matches by the manager name already printed in each row's
 * .mn2 div, so it works against the table's real static markup without
 * needing to touch/replace any existing rows.
 */
function renderEloColumn(data) {
  const table = document.getElementById("mgr-tbl");
  if (!table) return; // table not on this page/panel — nothing to do

  const headRow = table.querySelector("thead tr");
  if (headRow && !headRow.querySelector('[data-elo-col]')) {
    const th = document.createElement("th");
    th.className = "r";
    th.dataset.type = "num";
    th.dataset.eloCol = "1";
    th.textContent = "Elo";
    headRow.appendChild(th);
  }

  const managerByName = {};
  for (const m of data.managers) managerByName[m.manager] = m;

  table.querySelectorAll("tbody tr").forEach((tr) => {
    if (tr.querySelector('[data-elo-cell]')) return; // already rendered
    const nameEl = tr.querySelector(".mn2");
    const name = nameEl ? nameEl.firstChild?.textContent?.trim() : null;
    const match = name ? managerByName[name] : null;

    const td = document.createElement("td");
    td.className = "r";
    td.dataset.eloCell = "1";
    td.textContent = match ? match.elo : "—";
    tr.appendChild(td);

    // keep the click-to-sort data-vals array in sync
    try {
      const vals = JSON.parse(tr.dataset.vals || "[]");
      vals.push(match ? String(match.elo) : "0");
      tr.dataset.vals = JSON.stringify(vals);
    } catch (e) {
      // static rows without data-vals just skip sort-sync silently
    }
  });
}

// Auto-run on page load. Listen for "b12live:ready" elsewhere to render
// once data's in, e.g.:
//   document.addEventListener('b12live:ready', (e) => renderEloColumn(e.detail));
/*
 * Standalone Elo leaderboard — its own visible section rather than just a
 * bolt-on column, since persistent Elo is a new marquee feature and
 * deserves to be seen without digging through the old stats table. Shows
 * rank, manager, team, current rating, and a week-over-week trend arrow
 * (comparing the two most recent entries in eloHistory). New-for-2026
 * managers get a NEW badge instead of a trend, since they have no prior
 * week to compare against yet. Departed managers (Dillon Jacobs, Timmy
 * Hoffman, Braden Lord) still show up ranked by their frozen final rating,
 * marked with a FORMER badge instead of a trend since they're not playing
 * any more games to trend from.
 */
function renderEloLeaderboard(data) {
  const el = document.getElementById("live-elo");
  if (!el) return;

  const rows = data.managers.map((m, i) => {
    const hist = m.eloHistory;
    const isNew = !m.departed && m.managerSince === 2026 && hist.length === 0;

    let trendHtml;
    if (m.departed) {
      trendHtml = '<span class="elo-badge-former">FORMER</span>';
    } else if (isNew) {
      trendHtml = '<span class="elo-badge-new">NEW</span>';
    } else if (hist.length >= 2) {
      const prev = hist[hist.length - 2].rating;
      const delta = m.elo - prev;
      if (delta > 0.5) trendHtml = `<span class="elo-trend-up">▲ ${Math.round(delta)}</span>`;
      else if (delta < -0.5) trendHtml = `<span class="elo-trend-down">▼ ${Math.round(Math.abs(delta))}</span>`;
      else trendHtml = '<span class="elo-trend-flat">–</span>';
    } else {
      trendHtml = '<span class="elo-trend-flat">–</span>';
    }

    const rowClass = m.departed ? "elo-row elo-row-departed" : "elo-row";

    return `<div class="${rowClass}">
      <span class="elo-rank">#${i + 1}</span>
      <span class="elo-name">${m.manager}<span class="elo-team">${m.team}</span></span>
      <span class="elo-rating">${m.elo}</span>
      <span class="elo-trend">${trendHtml}</span>
    </div>`;
  }).join("");

  el.innerHTML = `
    <div class="elo-header-row">
      <span>Rank</span><span>Manager</span><span>Elo</span><span>Trend</span>
    </div>
    ${rows}
  `;
}

/*
 * Live scoreboard — this week's real matchups straight from ESPN.
 * Shows a "when the season starts" note until there are games to display,
 * so the section exists on the page all preseason instead of appearing
 * from nowhere in September.
 */
function renderScoreboard(data) {
  /*
   * CURRENT week only — so this is the Schedule panel's board, and nothing
   * else. It used to also fill #week1-scoreboard on the Week 1 page, which
   * was correct for exactly as long as the current week WAS Week 1. The
   * moment ESPN rolled over to Week 2, the Week 1 tab started showing Week 2
   * scores under a "Live Week 1 Scoreboard" heading. #week1-scoreboard is now
   * a mount for renderWeek1Results(), which is pinned to Week 1 by design.
   */
  const targets = ["live-scoreboard"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  if (!targets.length) return;
  const el = { set innerHTML(v) { targets.forEach((t) => { t.innerHTML = v; }); } };

  const games = (data.live && data.live.currentWeekMatchups) || [];
  const played = games.filter((g) => (g.homeScore || 0) > 0 || (g.awayScore || 0) > 0);
  if (!games.length || !played.length) {
    const wk = (data.live && data.live.currentMatchupPeriod) || 1;
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + `Scores appear here once Week ${wk} kicks off &mdash; they update automatically `
      + 'through Sunday and Monday night.</p>';
    return;
  }

  const week = data.live.currentMatchupPeriod;
  const nameAt = data.managerNameAt;
  const season = data.live.season;
  const rows = games.map((g) => {
    const home = nameAt(g.homeTeamId, season);
    const away = nameAt(g.awayTeamId, season);
    const hs = g.homeScore || 0, as = g.awayScore || 0;
    const decided = g.winner && g.winner !== "UNDECIDED";
    const homeWon = g.winner === "HOME", awayWon = g.winner === "AWAY";
    return `<div class="sb-row">
      <span class="sb-team${awayWon ? " sb-win" : ""}">${away}</span>
      <span class="sb-score${awayWon ? " sb-win" : ""}">${as.toFixed(2)}</span>
      <span class="sb-at">${decided ? "FINAL" : "vs"}</span>
      <span class="sb-score${homeWon ? " sb-win" : ""}">${hs.toFixed(2)}</span>
      <span class="sb-team sb-right${homeWon ? " sb-win" : ""}">${home}</span>
    </div>`;
  }).join("");

  el.innerHTML = `<div class="sb-head">Week ${week}${freshnessLabel()}</div>${rows}`;
}

function escHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

/*
 * The real draft board — every pick, grouped by round.
 *
 * espn_pull.py resolves player names from the roster payload, so a player who
 * was drafted and has since been dropped comes back with a null name. Those
 * still get a slot on the board (marked "dropped") rather than vanishing,
 * which would silently renumber the round.
 */
function renderDraftBoard(data) {
  const el = document.getElementById("draft-board");
  if (!el) return;

  const picks = (data.live && data.live.draftPicks) || [];
  if (!picks.length) {
    const done = data.live && data.live.draftCompleted;
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + (done
        ? "The draft is complete, but the results haven't been pulled yet. "
          + "The board fills in on the next scheduled ESPN pull."
        : "Draft results appear here as soon as the draft is complete.")
      + "</p>";
    return;
  }

  const season = data.live.season;
  const nameAt = data.managerNameAt;

  const rounds = new Map();
  picks.forEach((p) => {
    const r = p.round || 1;
    if (!rounds.has(r)) rounds.set(r, []);
    rounds.get(r).push(p);
  });

  const html = [...rounds.keys()].sort((a, b) => a - b).map((r) => {
    const list = rounds.get(r)
      .slice()
      .sort((a, b) => (a.overallPickNumber || 0) - (b.overallPickNumber || 0));
    const cells = list.map((p) => {
      const label = `${r}.${String(p.roundPickNumber || 0).padStart(2, "0")}`;
      const owner = nameAt(p.teamId, season);
      const who = p.name
        ? escHtml(p.name)
        : '<span style="color:var(--muted);font-style:italic">dropped since draft</span>';
      const meta = [p.pos, p.proTeam].filter(Boolean).join(" · ");
      return `<div class="rdb-pick">
        <span class="rdb-num">${label}</span>
        <span class="rdb-body">
          <span class="rdb-player">${who}</span>
          <span class="rdb-owner">${escHtml(owner)}${meta ? ` <span class="rdb-pos">${escHtml(meta)}</span>` : ""}</span>
        </span>
      </div>`;
    }).join("");
    return `<div class="rdb-round">
      <div class="rdb-round-head">Round ${r}</div>
      <div class="rdb-grid">${cells}</div>
    </div>`;
  }).join("");

  el.innerHTML = `<p class="note" style="margin-bottom:1.5rem">${picks.length} picks`
    + ` &middot; ${rounds.size} rounds.</p>${html}`;
}

/* ============================================================
   DIRECT ESPN POLLING  —  真 live scoring
   ------------------------------------------------------------
   GitHub Actions cron can't run faster than every 5 minutes and
   is delayed under load, so the committed espn_data.json is a
   30-minute snapshot at best. That's fine for Elo and records,
   useless for watching a Sunday.

   This league is PUBLIC and ESPN's read API sends permissive CORS
   headers, which means the visitor's own browser can call ESPN
   directly — verified from this exact origin, 200 with readable
   JSON in ~185ms. So scores refresh every 45 seconds in the page
   without touching GitHub at all.

   Design rules:
     - espn_data.json remains the source of truth on first paint,
       so the page is never blank and works offline.
     - Polling only ever ADDS freshness. Any failure (CORS change,
       rate limit, ESPN outage) silently falls back to the
       committed snapshot rather than blanking the board.
     - Three consecutive failures stops polling for the session.
     - Paused while the tab is hidden; resumes on focus. No point
       hammering ESPN for a tab nobody is looking at.
   ============================================================ */
const ESPN_LEAGUE = 1480327482;
const POLL_MS = 45000;
const POLL_MAX_FAILURES = 3;
let LIVE_META = null;      // { asOf: Date, source: "espn-live" | "snapshot" }
let _pollTimer = null, _pollFails = 0, _pollStopped = false;

function espnMatchupUrl(season, period) {
  return `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}`
    + `/segments/0/leagues/${ESPN_LEAGUE}?view=mMatchupScore&scoringPeriodId=${period}`;
}

// ESPN's raw schedule -> the same shape espn_pull.py writes, so every
// renderer downstream is unaware of which source it got.
function normalizeEspnMatchups(schedule, period) {
  const num = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);
  return (schedule || [])
    .filter((m) => m.matchupPeriodId === period)
    .map((m) => {
      const h = m.home || {}, a = m.away || {};
      const pick = (s, live, proj) => ({
        score: num(s.totalPoints) || 0,
        live: num(s.totalPointsLive != null ? s.totalPointsLive : s.totalPoints) || 0,
        proj: num(s.totalProjectedPointsLive != null
          ? s.totalProjectedPointsLive : s.totalProjectedPoints),
      });
      const H = pick(h), A = pick(a);
      return {
        matchupPeriodId: m.matchupPeriodId,
        homeTeamId: h.teamId, homeScore: H.score, homeLive: H.live, homeProjected: H.proj,
        awayTeamId: a.teamId, awayScore: A.score, awayLive: A.live, awayProjected: A.proj,
        winner: m.winner || "UNDECIDED",
        playoffTierType: m.playoffTierType || "NONE",
      };
    });
}

/*
 * One poll, and the whole season comes back with it.
 *
 * THE BUG THIS REPLACES, because it is easy to reintroduce:
 *
 * The poll used to read the week number out of the committed snapshot —
 * `data.live.currentMatchupPeriod` — ask ESPN for exactly that week, and
 * never look at what week ESPN actually says it is. That is fine right up
 * until the snapshot stops updating. The scheduled pull broke on 2026-10-13
 * with the file frozen on Week 6, and from then on every visitor's browser
 * dutifully asked ESPN for Week 6, forever. The nav tab read "Week 6" in
 * November, the standings were four weeks light, and Head-to-Head was missing
 * eighteen games — all while a live connection to ESPN was working perfectly
 * and fetching the wrong thing.
 *
 * Two changes fix it and make the page self-healing:
 *
 *   1. The current week comes from ESPN's own `status` block, not from the
 *      file. The snapshot is a starting point, never the authority on "now".
 *   2. seasonMatchups is rebuilt from EVERY decided game in the response
 *      rather than splicing in one week. The response always carried all 14
 *      weeks — `fullSchedule` below was already keeping them for strength of
 *      schedule — so the missing weeks were sitting in memory, discarded.
 *
 * Net effect: if the cron dies again, the committed file goes stale but the
 * site does not. Anyone who opens it gets a complete, current season.
 */
async function pollEspnOnce() {
  const data = window.B12Live;
  if (!data || !data.live) return false;
  const season = data.live.season;
  const snapshotPeriod = data.live.currentMatchupPeriod || 1;

  const res = await fetch(espnMatchupUrl(season, snapshotPeriod), { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const json = await res.json();

  // ESPN is the authority on what week it is. Fall back to the snapshot only
  // if the status block is missing or nonsensical.
  const reported = json.status && json.status.currentMatchupPeriod;
  const period = (Number.isFinite(reported) && reported > 0) ? reported : snapshotPeriod;
  if (period !== snapshotPeriod) {
    console.info(`ESPN reports week ${period}; the committed snapshot said `
      + `${snapshotPeriod}. Using ESPN and rebuilding the season from this response.`);
  }
  data.live.currentMatchupPeriod = period;

  const games = normalizeEspnMatchups(json.schedule, period);
  if (!games.length) throw new Error("no matchups for period " + period);

  const num = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);
  // Every fixture, played or not — strength of schedule needs the unplayed ones.
  data.live.fullSchedule = (json.schedule || []).map((m) => {
    const h = m.home || {}, a = m.away || {};
    return {
      matchupPeriodId: m.matchupPeriodId,
      homeTeamId: h.teamId, awayTeamId: a.teamId,
      homeScore: num(h.totalPoints) || 0, awayScore: num(a.totalPoints) || 0,
      winner: m.winner || "UNDECIDED",
      playoffTierType: m.playoffTierType || "NONE",
    };
  });

  data.live.currentWeekMatchups = games;

  /*
   * Rebuild the completed season from this response. Replacing rather than
   * merging is deliberate: the response is a complete, self-consistent view,
   * so there is nothing in the old array worth preserving and merging would
   * only risk keeping a superseded score. Weeks the snapshot never had come
   * back for free.
   */
  const rebuilt = (json.schedule || [])
    .filter((m) => m.winner && m.winner !== "UNDECIDED")
    .map((m) => {
      const h = m.home || {}, a = m.away || {};
      return {
        matchupPeriodId: m.matchupPeriodId,
        homeTeamId: h.teamId, homeScore: num(h.totalPoints) || 0,
        homeLive: num(h.totalPointsLive != null ? h.totalPointsLive : h.totalPoints) || 0,
        homeProjected: num(h.totalProjectedPointsLive != null
          ? h.totalProjectedPointsLive : h.totalProjectedPoints),
        awayTeamId: a.teamId, awayScore: num(a.totalPoints) || 0,
        awayLive: num(a.totalPointsLive != null ? a.totalPointsLive : a.totalPoints) || 0,
        awayProjected: num(a.totalProjectedPointsLive != null
          ? a.totalProjectedPointsLive : a.totalProjectedPoints),
        winner: m.winner,
        playoffTierType: m.playoffTierType || "NONE",
      };
    })
    .sort((x, y) => x.matchupPeriodId - y.matchupPeriodId);

  // Guard against a thin response quietly deleting known history: only accept
  // the rebuild if it covers at least as much as we already had.
  const had = (data.live.seasonMatchups || []).length;
  if (rebuilt.length >= had) {
    data.live.seasonMatchups = rebuilt;
  } else {
    console.warn(`Poll returned ${rebuilt.length} decided games but the snapshot `
      + `already had ${had}; keeping the snapshot rather than losing history.`);
  }

  /*
   * Elo, records and the H2H grid are all derived from `matches`, which
   * elo.js builds once at load from the snapshot. Rebuild it here or those
   * three stay frozen at whatever the file contained — which is exactly how
   * the standings ended up four weeks behind a working live connection.
   */
  try {
    if (typeof buildMatchListFromEspnFiles === "function") {
      data.matches = buildMatchListFromEspnFiles(data.history || { seasons: {} }, data.live);
      if (typeof computeElo === "function") {
        const elo = computeElo(data.matches, {
          resetSeasons: MANAGER_START_SEASON, currentSeason: season,
        });
        data.ratings = elo.ratings;
        data.eloHistory = elo.history;
        data.departedRatings = elo.departedRatings;
        data.departedHistory = elo.departedHistory;
        (data.managers || []).forEach((m) => {
          const r = m.departed ? elo.departedRatings[m.teamId] : elo.ratings[m.teamId];
          if (r != null) m.elo = Math.round(r);
        });
        data.managers = (data.managers || []).slice().sort((a, b) => b.elo - a.elo);
        try { renderEloColumn(data); } catch (e) { console.error(e); }
        try { renderEloLeaderboard(data); } catch (e) { console.error(e); }
      }
    }
  } catch (e) { console.error("Elo rebuild failed:", e); }

  LIVE_META = { asOf: new Date(), source: "espn-live" };

  // Re-render only what depends on live scoring. The Cup bracket is included
  // because it can now seed off live scores when ESPN is slow to finalise a
  // week — see hcGetTeamWeekScores.
  try { renderScoreboard(data); } catch (e) { console.error(e); }
  try { renderCupQualification(data); } catch (e) { console.error(e); }
  try {
    if (typeof computeHawkinsCup === "function") {
      data.hawkinsCup = computeHawkinsCup(data.matches, season, data.managerNameAt, data.live);
      renderHawkinsCup(data.hawkinsCup);
    }
  } catch (e) { console.error(e); }
  // Cup scoreboard AFTER the bracket recompute above — it reads data.hawkinsCup,
  // so running it first would paint a round stale by one tick.
  try { renderCupScoreboard(data); } catch (e) { console.error(e); }
  try { renderWeek2(data); } catch (e) { console.error(e); }
  try { renderWeek1Results(data); } catch (e) { console.error(e); }
  try { renderWeekHeader(data); } catch (e) { console.error(e); }
  try { renderSOS(data); } catch (e) { console.error(e); }
  try { renderSeasonTable(data); } catch (e) { console.error(e); }
  try { renderSeasonResults(data); } catch (e) { console.error(e); }
  try { renderPlayoffPath(data); } catch (e) { console.error(e); }
  try { renderPowerRankings(data); } catch (e) { console.error(e); }
  try { renderScheduleSwap(data); } catch (e) { console.error(e); }

  /*
   * Tell the page a poll landed. index.html's Head-to-Head matrix listens for
   * this to fold newly-final games into its grid; without it the matrix would
   * only ever reflect what was final when the tab was opened, because
   * buildH2H() runs inline at parse time and data.matches is never rebuilt.
   *
   * Same detail object as b12live:ready, so a listener can handle both.
   */
  try {
    document.dispatchEvent(new CustomEvent("b12live:updated", { detail: data }));
  } catch (e) { console.error(e); }
  return true;
}

function startEspnPolling() {
  if (_pollStopped) return;
  const tick = async () => {
    if (document.hidden) return;               // paused while tab is in the background
    try {
      await pollEspnOnce();
      _pollFails = 0;
    } catch (err) {
      _pollFails += 1;
      console.warn(`ESPN live poll failed (${_pollFails}/${POLL_MAX_FAILURES}):`, err.message);
      if (_pollFails >= POLL_MAX_FAILURES) {
        _pollStopped = true;
        clearInterval(_pollTimer);
        console.warn("Live polling disabled for this session — falling back to the "
          + "committed espn_data.json snapshot.");
        try { renderCupQualification(window.B12Live); } catch (e) {}
      }
    }
  };
  tick();
  _pollTimer = setInterval(tick, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
}

function freshnessLabel() {
  if (!LIVE_META) return "";
  const secs = Math.max(0, Math.round((Date.now() - LIVE_META.asOf.getTime()) / 1000));
  const when = secs < 10 ? "just now"
    : secs < 90 ? secs + "s ago"
    : Math.round(secs / 60) + "m ago";
  return ` &middot; live from ESPN, ${when}`;
}

/*
 * LIVE HAWKINS CUP QUALIFICATION
 *
 * Week 1 decides the Cup field: top 8 of 12 scores are in, bottom 4 are out.
 * The bracket in hawkins-cup.js deliberately stays "TBD" until Week 1 is
 * FINAL, because elo.js filters out any matchup still marked UNDECIDED — you
 * don't want a seeded bracket reshuffling itself all Sunday afternoon.
 *
 * But that left nothing to watch during the games. This is the running
 * leaderboard: current Week 1 points, who's in, who's out, and how far the
 * bubble teams are from the cut. It is explicitly labelled IN PROGRESS until
 * every game is decided, then switches to FINAL and matches the bracket.
 *
 * It reads currentWeekMatchups (which DOES carry in-progress scores) while
 * Week 1 is live, and falls back to seasonMatchups once the league moves on
 * to Week 2 so the page keeps showing the real qualification result.
 */
function renderCupQualification(data) {
  const el = document.getElementById("cup-qualification");
  if (!el) return;

  const live = data.live || {};
  const period = live.currentMatchupPeriod;
  const season = live.season;
  const nameAt = data.managerNameAt;

  // Week 1 games, wherever they currently live.
  let games = (live.seasonMatchups || []).filter((g) => g.matchupPeriodId === 1);
  if (!games.length && period === 1) games = live.currentWeekMatchups || [];

  // Because the ranking is projection-based, the board is meaningful BEFORE
  // anyone has scored a point — it shows the projected field. Only bail if we
  // have neither points nor projections to work with.
  const anyPoints = games.some((g) => (g.homeScore || 0) > 0 || (g.awayScore || 0) > 0);
  const anyProj = games.some((g) => g.homeProjected != null || g.awayProjected != null);
  if (!games.length || (!anyPoints && !anyProj)) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Week 1 projections aren't available yet. Once they are, this becomes a "
      + "running leaderboard of who's in the Cup field and who's on the wrong "
      + "side of the cut, refreshed live from ESPN.</p>";
    return;
  }

  const decided = games.filter((g) => g.winner && g.winner !== "UNDECIDED").length;
  const isFinal = decided === games.length && games.length >= 6;

  // Ranked by ESPN's LIVE PROJECTED final score, not by points already
  // banked. With a Wednesday opener, raw points would rank whoever happened
  // to own a Seahawk first and leave everyone else tied on zero — technically
  // true, completely uninformative. The projection is opponent-adjusted,
  // injury-aware, and converges on the real number as games finish.
  //
  // Once every game is final the projection is moot, so the board switches to
  // actual points, which is what the bracket seeds off.
  const scores = [];
  games.forEach((g) => {
    scores.push({
      teamId: g.homeTeamId,
      pts: g.homeLive != null ? g.homeLive : (g.homeScore || 0),
      proj: g.homeProjected,
    });
    scores.push({
      teamId: g.awayTeamId,
      pts: g.awayLive != null ? g.awayLive : (g.awayScore || 0),
      proj: g.awayProjected,
    });
  });

  // If projections are missing (older pull, or the pull predates this field)
  // fall back to actual points so the board still works.
  const haveProj = scores.filter((s) => s.proj != null).length === scores.length;
  const rankBy = (s) => (isFinal || !haveProj ? s.pts : s.proj);
  scores.sort((a, b) => rankBy(b) - rankBy(a));

  const SPOTS = 8;
  const cut = scores[SPOTS - 1] ? rankBy(scores[SPOTS - 1]) : 0;
  const firstOut = scores[SPOTS] ? rankBy(scores[SPOTS]) : 0;

  // ---- Cup odds ----------------------------------------------------------
  // Moved here from the old roster-based "Projected Cup Field", now seeded
  // from ESPN's projections. A ranking alone implies the field is settled; it
  // isn't, because the gap between best and worst roster (~10 pts) is small
  // next to weekly scoring noise (~23 pts).
  //
  // Crucially the uncertainty SHRINKS as the week resolves: with five of six
  // games final there is very little left to happen, so odds should harden
  // toward 100/0. Scaling the standard deviation by the square root of the
  // unplayed fraction does that, and lands exactly on 0 when everything is in.
  const odds = (() => {
    const n = scores.length;
    const remainingFrac = Math.max(0, 1 - decided / games.length);
    if (isFinal || remainingFrac === 0) {
      return scores.map((_, i) => (i < SPOTS ? 1 : 0));   // decided
    }
    // league scoring spread, from real history where available
    const hist = (data.history && data.history.seasons) || {};
    const past = [];
    Object.keys(hist).forEach((s) => (hist[s].allMatchups || []).forEach((m) => {
      if (m.winner === "UNDECIDED" || (m.playoffTierType || "NONE") !== "NONE") return;
      past.push(m.homeScore, m.awayScore);
    }));
    let sd = 23.4;
    if (past.length >= 50) {
      const mu = past.reduce((a, b) => a + b, 0) / past.length;
      sd = Math.sqrt(past.reduce((a, b) => a + (b - mu) * (b - mu), 0) / past.length);
    }
    sd *= Math.sqrt(remainingFrac);

    const mu = scores.map(rankBy);
    let seed = 20260913;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const gauss = () => {
      const u = rnd() || 1e-9, v = rnd();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    const SIMS = 20000;
    const made = new Array(n).fill(0);
    const draw = new Array(n);
    for (let s = 0; s < SIMS; s++) {
      for (let i = 0; i < n; i++) draw[i] = { i, v: mu[i] + gauss() * sd };
      draw.sort((a, b) => b.v - a.v);
      for (let k = 0; k < SPOTS && k < n; k++) made[draw[k].i]++;
    }
    return made.map((c) => c / SIMS);
  })();

  const rows = scores.map((s, i) => {
    const inField = i < SPOTS;
    const margin = inField ? rankBy(s) - firstOut : rankBy(s) - cut;
    const divider = i === SPOTS
      ? `<div class="cq-cut"><span>Cut line &mdash; ${cut.toFixed(2)}`
        + `${isFinal ? " pts" : " projected (and moving)"}</span></div>`
      : "";
    return divider + `<div class="cq-row${inField ? "" : " out"}">
      <span class="cq-rank">${i + 1}</span>
      <span class="cq-mgr">${escHtml(nameAt(s.teamId, season))}</span>
      <span class="cq-proj">${s.proj != null ? s.proj.toFixed(2) : "&mdash;"}</span>
      <span class="cq-pts">${s.pts.toFixed(2)}</span>
      <span class="cq-margin">${margin >= 0 ? "+" : ""}${margin.toFixed(2)}</span>
      <span class="cq-oddsbar"><span class="cq-oddsfill" style="width:${Math.round(odds[i]*100)}%"></span></span>
      <span class="cq-odds">${Math.round(odds[i]*100)}%</span>
      <span class="cq-tag">${inField ? "IN" : "OUT"}</span>
    </div>`;
  }).join("");

  const banner = isFinal
    ? '<div class="cq-status final">Final &mdash; Cup field is set</div>'
    : `<div class="cq-status live">Projected &mdash; ${decided} of ${games.length} games final${freshnessLabel()}</div>`;

  el.innerHTML = banner
    + `<div class="cq-list">
        <div class="cq-row head"><span class="cq-rank"></span><span class="cq-mgr">Manager</span>
        <span class="cq-proj">Proj</span><span class="cq-pts">Actual</span>
        <span class="cq-margin">Margin</span><span class="cq-oddsbar"></span>
        <span class="cq-odds">Cup Odds</span><span class="cq-tag"></span></div>
        ${rows}
      </div>`
    + '<p class="note" style="margin-top:1rem">'
    + (isFinal
        ? "Final Week 1 scores. The eight above the line are seeded 1&ndash;8 in the bracket below."
        : "<strong>Ranked by ESPN's projected final score</strong>, which is the only meaningful "
          + "ordering until everyone has played &mdash; actual points just favour whoever owns a "
          + "Wednesday or Thursday player. Margin is against the projected cut line. "
          + "Nothing is settled until the last Monday night snap.")
    + "</p>";
}

/*
 * "How The Board Fell" — the league-wide shape of the draft.
 *
 * The single most useful number here is mean ADP deviation by position:
 * pick number minus ADP, averaged. Negative means the league consistently
 * took that position EARLIER than the market does. It explains why almost
 * everybody's individual value score came out negative — you cannot all
 * reach on running backs and also all beat ADP.
 *
 * K/DST are excluded for the same reason they're excluded from grading:
 * their ADP in this pool is a synthetic bottom-of-board rank.
 */
function renderDraftTrends(data) {
  const el = document.getElementById("draft-trends");
  if (!el) return;
  const raw = (data.live && data.live.draftPicks) || [];
  const grader = window.__b12grades;
  if (!raw.length || !grader) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Draft trends appear once the results have been pulled from ESPN.</p>";
    return;
  }

  const picks = raw.map((pk) => ({ ...pk, p: grader.findPlayer(pk) })).filter((x) => x.p);
  const priced = picks.filter((x) => x.p.pos !== "K" && x.p.pos !== "DST")
    .map((x) => ({
      name: x.p.name, pos: x.p.pos,
      label: x.round + "." + String(x.roundPickNumber).padStart(2, "0"),
      dev: x.overallPickNumber - x.p.adpAvg,
    }));
  if (!priced.length) { el.innerHTML = ""; return; }

  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const POS = ["RB", "WR", "TE", "QB"];
  const stats = POS.map((pos) => {
    const set = priced.filter((x) => x.pos === pos).map((x) => x.dev);
    return set.length ? {
      pos, n: set.length, dev: mean(set),
      reached: set.filter((v) => v < -8).length,
      stole: set.filter((v) => v > 8).length,
    } : null;
  }).filter(Boolean).sort((a, b) => a.dev - b.dev);

  const maxAbs = Math.max(...stats.map((s) => Math.abs(s.dev)), 1);
  const bars = stats.map((s) => {
    const pct = Math.round((Math.abs(s.dev) / maxAbs) * 50);
    const early = s.dev < 0;
    return `<div class="rdt-row">
      <span class="rdt-pos">${s.pos}</span>
      <span class="rdt-bar">
        <span class="rdt-fill ${early ? "early" : "late"}"
              style="${early ? "right:50%" : "left:50%"};width:${pct}%"></span>
        <span class="rdt-mid"></span>
      </span>
      <span class="rdt-val ${early ? "early" : "late"}">${s.dev > 0 ? "+" : ""}${s.dev.toFixed(1)}</span>
      <span class="rdt-note">${s.reached} reaches / ${s.stole} steals of ${s.n}</span>
    </div>`;
  }).join("");

  const firstOf = {};
  picks.forEach((x) => { if (firstOf[x.p.pos] == null) firstOf[x.p.pos] = x.overallPickNumber; });
  const r1 = picks.filter((x) => x.round === 1)
    .reduce((acc, x) => { acc[x.p.pos] = (acc[x.p.pos] || 0) + 1; return acc; }, {});

  const sorted = priced.slice().sort((a, b) => a.dev - b.dev);
  const list = (arr, cls) => arr.map((x) => `<div class="rdt-item">
      <span class="rdt-d ${cls}">${x.dev > 0 ? "+" : ""}${Math.round(x.dev)}</span>
      <span class="rdt-nm">${escHtml(x.name)}</span>
      <span class="rdt-meta">${x.pos} &middot; ${x.label}</span>
    </div>`).join("");

  const totalR = priced.filter((x) => x.dev < -8).length;
  const totalS = priced.filter((x) => x.dev > 8).length;

  el.innerHTML = `
    <p class="note" style="margin-bottom:1.4rem">Mean ADP deviation by position &mdash; how many picks
      earlier or later than the market this league took each position.
      <strong>Negative = the room reached.</strong> K and D/ST are excluded (no real ADP).</p>
    <div class="rdt-chart">
      <div class="rdt-axis"><span>drafted earlier than ADP</span><span>later than ADP</span></div>
      ${bars}
    </div>
    <div class="rdt-cards">
      <div class="rdt-card">
        <div class="rdt-card-h">Biggest Reaches</div>${list(sorted.slice(0, 5), "neg")}
      </div>
      <div class="rdt-card">
        <div class="rdt-card-h">Biggest Steals</div>${list(sorted.slice(-5).reverse(), "pos")}
      </div>
    </div>
    <p class="note" style="margin-top:1.3rem">Round 1 went
      <strong>${r1.RB || 0} RB, ${r1.WR || 0} WR</strong>${(r1.QB || r1.TE) ? "" : " &mdash; no QB, no TE"}.
      First QB off the board at pick <strong>${firstOf.QB || "&mdash;"}</strong>,
      first TE at <strong>${firstOf.TE || "&mdash;"}</strong>.
      Across ${priced.length} priced picks there were <strong>${totalR} reaches</strong>
      and only <strong>${totalS} steals</strong>, which is why most managers show a negative
      value score: the room bid RB and WR up, and left QB and TE sitting.</p>`;
}

/*
 * Rosters page — every team side by side, starters first then bench.
 * Populates after the draft; shows a note until then.
 */
function renderRostersPage(data) {
  const el = document.getElementById("rosters-body");
  if (!el) return;

  const rosters = (data.live && data.live.rosters) || {};
  const teamIds = Object.keys(rosters).filter((id) => (rosters[id] || []).length);
  if (!teamIds.length) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Rosters appear here once the draft results have been pulled from ESPN "
      + "&mdash; they refresh automatically as adds, drops and trades happen.</p>";
    return;
  }

  const season = data.live.season;
  const nameAt = data.managerNameAt;
  const POS_ORDER = { QB: 0, RB: 1, WR: 2, TE: 3, K: 4, DST: 5 };
  const teamNameById = {};
  ((data.live && data.live.standings) || []).forEach((t) => { teamNameById[t.teamId] = t.name; });

  const cards = teamIds
    .map(Number)
    .sort((a, b) => nameAt(a, season).localeCompare(nameAt(b, season)))
    .map((id) => {
      const list = (rosters[id] || []).slice().sort((a, b) => {
        if (a.starter !== b.starter) return a.starter ? -1 : 1;
        return (POS_ORDER[a.pos] ?? 9) - (POS_ORDER[b.pos] ?? 9);
      });
      let benchStarted = false;
      const rows = list.map((p) => {
        let divider = "";
        if (!p.starter && !benchStarted) {
          benchStarted = true;
          divider = '<div class="rp-divider">Bench</div>';
        }
        const inj = p.injuryStatus && p.injuryStatus !== "ACTIVE"
          ? `<span class="rp-inj">${escHtml(p.injuryStatus.slice(0, 3))}</span>` : "";
        return `${divider}<div class="rp-row${p.starter ? "" : " bench"}">
          <span class="rp-slot">${p.starter ? escHtml(p.pos) : "BN"}</span>
          <span class="rp-name">${escHtml(p.name) || "&mdash;"}${inj}</span>
          <span class="rp-meta">${escHtml(p.proTeam || "")}</span>
        </div>`;
      }).join("");
      return `<div class="rp-card">
        <div class="rp-head">
          <div class="rp-mgr">${escHtml(nameAt(id, season))}</div>
          <div class="rp-team">${escHtml(teamNameById[id] || "")}</div>
        </div>
        <div class="rp-list">${rows}</div>
      </div>`;
    }).join("");

  el.innerHTML = `<div class="rp-grid">${cards}</div>`;
}

/* ===========================================================================
 * LIVE HAWKINS CUP SCOREBOARD  +  WEEK 2 PANEL
 *
 * THE THING TO UNDERSTAND BEFORE READING ANY OF THIS: a Cup pairing is not an
 * ESPN matchup. The Cup seeds 1v8 / 4v5 / 2v7 / 3v6 off Week 1 point totals.
 * ESPN's regular-season schedule was drawn months before those seeds existed.
 * The two only coincide by luck.
 *
 * In Week 2 of 2026 exactly two of the four quarterfinals are also real ESPN
 * head-to-heads (2v7 Guarnaccia/Beland, 4v5 Carullo/Peretz). The other two —
 * 1v8 Lisa/Hawkins and 3v6 Furnari/Sweeney — are each playing somebody else
 * entirely, and the Cup simply compares their two weekly totals.
 *
 * Consequence: a manager can win their ESPN matchup and be eliminated from the
 * Cup on the same Sunday. If this board just mirrored ESPN's scoreboard it
 * would show the wrong opponent for half the bracket and everyone would
 * reasonably conclude the site was broken. So it renders the CUP opponent and
 * names the ESPN opponent underneath whenever they differ.
 * =========================================================================== */

const CUP_ROUND_NAME = { 2: "Quarterfinals", 3: "Semifinals", 4: "Final" };

/*
 * Every team's number for a given week: live-first points, ESPN's live
 * projection, who ESPN has them playing, and whether ESPN has stamped it
 * final. currentWeekMatchups is checked first because it is the pool the
 * 45-second poll refreshes; seasonMatchups backfills weeks the league has
 * already moved past.
 */
function cupWeekScores(live, week) {
  const out = {};
  const pools = [live.currentWeekMatchups || [], live.seasonMatchups || []];
  pools.forEach((pool) => {
    pool.forEach((g) => {
      if ((g.matchupPeriodId != null ? g.matchupPeriodId : g.week) !== week) return;
      const decided = !!(g.winner && g.winner !== "UNDECIDED");
      const put = (id, pts, proj, oppId) => {
        if (id == null || out[id]) return;   // first pool wins — it's the freshest
        out[id] = { pts: pts || 0, proj: proj != null ? proj : null, oppId, decided };
      };
      put(g.homeTeamId, g.homeLive != null ? g.homeLive : g.homeScore,
          g.homeProjected, g.awayTeamId);
      put(g.awayTeamId, g.awayLive != null ? g.awayLive : g.awayScore,
          g.awayProjected, g.homeTeamId);
    });
  });
  return out;
}

function renderCupScoreboard(data) {
  const targets = ["cup-scoreboard", "cup-scoreboard-2"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  if (!targets.length) return;
  const write = (v) => targets.forEach((t) => { t.innerHTML = v; });

  const live = data.live || {};
  const season = live.season;
  const nameAt = data.managerNameAt;
  const cup = data.hawkinsCup
    || (window.B12Live && window.B12Live.hawkinsCup)
    || (typeof computeHawkinsCup === "function"
        ? computeHawkinsCup(data.matches, season, nameAt, live)
        : null);

  if (!cup || cup.status !== "determined") {
    write('<p class="note" style="border:none;padding-left:0">'
      + 'The Cup field is set the moment Week 1 goes final. Quarterfinal cards '
      + 'appear here with live scoring as soon as the bracket exists.</p>');
    return;
  }

  // Show the furthest round that actually has pairings, never ahead of the
  // week the league is on. cup.sf stays empty until every QF is final, and
  // cup.final stays null until both SFs are — so this degrades backwards on
  // its own without needing to know the calendar.
  const period = live.currentMatchupPeriod || 2;
  let pairs, roundWeek;
  if (period >= 4 && cup.final) { pairs = [cup.final]; roundWeek = 4; }
  else if (period >= 3 && cup.sf && cup.sf.length) { pairs = cup.sf; roundWeek = 3; }
  else { pairs = cup.qf || []; roundWeek = 2; }
  const roundName = CUP_ROUND_NAME[roundWeek] || "Quarterfinals";

  if (!pairs.length) {
    write('<p class="note" style="border:none;padding-left:0">'
      + `The ${roundName.toLowerCase()} fill in once the previous round is final.</p>`);
    return;
  }

  const scores = cupWeekScores(live, roundWeek);
  const teamNameById = {};
  Object.keys(TEAM_MANAGER_MAP).forEach((id) => {
    teamNameById[id] = TEAM_MANAGER_MAP[id].team;
  });

  const cards = pairs.map((p, i) => {
    const A = p.teamA, B = p.teamB;
    if (!A || !B) return "";
    const sa = scores[A.teamId] || { pts: 0, proj: null, oppId: null, decided: false };
    const sb = scores[B.teamId] || { pts: 0, proj: null, oppId: null, decided: false };

    // A Cup game is over only when BOTH sides' weeks are over — which for a
    // split pairing means two different ESPN matchups both going final.
    const done = sa.decided && sb.decided;
    const started = sa.pts > 0 || sb.pts > 0;
    const aWin = done && sa.pts >= sb.pts;   // ties break to the better seed
    const bWin = done && sb.pts > sa.pts;
    const state = done ? "Final" : started ? "Live" : "Pregame";
    const stateCls = done ? "final" : started ? "live" : "";

    const side = (t, s, win, lose) => `<div class="cs-side${win ? " win" : ""}${lose ? " lose" : ""}">
      <span class="cs-seed">${t.seed != null ? "#" + t.seed : "&mdash;"}</span>
      <span class="cs-who">
        <span class="cs-mgr">${escHtml(t.name)}</span>
        <span class="cs-team">${escHtml(teamNameById[t.teamId] || "")}</span>
      </span>
      <span class="cs-nums">
        <span class="cs-pts">${s.pts.toFixed(2)}</span>
        <span class="cs-proj">${s.proj != null ? "proj " + s.proj.toFixed(1) : "&nbsp;"}</span>
      </span>
    </div>`;

    // Is this Cup pairing also the ESPN head-to-head? If not, say who each of
    // them is actually playing — otherwise the numbers look unexplainable.
    const sameGame = sa.oppId != null && sa.oppId === B.teamId;
    let foot;
    if (sameGame) {
      foot = `<div class="cs-foot"><strong>Head to head on ESPN.</strong> `
        + `This is their real Week ${roundWeek} matchup &mdash; the Cup result and the `
        + `regular-season result are the same game.</div>`;
    } else {
      const aOpp = sa.oppId != null ? nameAt(sa.oppId, season) : "&mdash;";
      const bOpp = sb.oppId != null ? nameAt(sb.oppId, season) : "&mdash;";
      foot = `<div class="cs-foot cs-split"><strong>Not an ESPN matchup.</strong> `
        + `${escHtml(A.name)} plays ${escHtml(aOpp)}, ${escHtml(B.name)} plays `
        + `${escHtml(bOpp)}. The Cup compares their two weekly totals, so either can `
        + `win on ESPN and still go out here.</div>`;
    }

    const margin = Math.abs(sa.pts - sb.pts);
    const marginLine = started && !done
      ? `<div class="cs-foot">${escHtml((sa.pts >= sb.pts ? A : B).name)} leads by `
        + `<strong>${margin.toFixed(2)}</strong>.</div>`
      : done
        ? `<div class="cs-foot"><strong>${escHtml((aWin ? A : B).name)}</strong> advances by `
          + `${margin.toFixed(2)}.</div>`
        : "";

    const label = roundWeek === 4 ? "Hawkins Cup Final"
      : `${roundName.replace(/s$/, "")} ${i + 1}`;

    return `<article class="cs-card">
      <div class="cs-top">
        <span class="cs-label">${label}</span>
        <span class="cs-state ${stateCls}">${state}</span>
      </div>
      ${side(A, sa, aWin, bWin)}
      ${side(B, sb, bWin, aWin)}
      ${marginLine}
      ${foot}
    </article>`;
  }).join("");

  write(`<div class="cs-head">
      <span class="cs-round">${roundName} &middot; Week ${roundWeek}</span>
      <span class="cs-when">${cup.provisional ? "Seeds provisional &middot; " : ""}`
    + `Live scoring${freshnessLabel()}</span>
    </div>
    <div class="cs-grid">${cards}</div>`);
}

/*
 * Week 2's real ESPN scoreboard — all six matchups, live points plus ESPN's
 * projected final, tagged with what each game means for the Cup.
 *
 * Unlike renderScoreboard() this renders BEFORE anyone has scored, because
 * with projections there is something worth looking at on a Wednesday.
 */
function renderWeek2(data) {
  const el = document.getElementById("week2-scoreboard");
  if (!el) return;

  const live = data.live || {};
  const season = live.season;
  const nameAt = data.managerNameAt;
  const week = live.currentMatchupPeriod || 2;

  let games = (live.currentWeekMatchups || []).filter((g) =>
    g.matchupPeriodId === week);
  if (!games.length) {
    games = (live.seasonMatchups || []).filter((g) => g.matchupPeriodId === week);
  }
  if (!games.length) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + `Week ${week} matchups aren't posted yet. They appear here automatically.</p>`;
    return;
  }

  const cup = data.hawkinsCup || (window.B12Live && window.B12Live.hawkinsCup);
  const seedOf = {};
  if (cup && cup.status === "determined") {
    (cup.qualifiers || []).forEach((q) => { seedOf[q.teamId] = q.seed; });
  }
  // Which teams are still alive in whichever Cup round matches this week.
  const alive = {};
  if (cup && cup.status === "determined" && week === 2) {
    (cup.qf || []).forEach((m) => { alive[m.teamA.teamId] = 1; alive[m.teamB.teamId] = 1; });
  }

  const cards = games.map((g, i) => {
    const hs = g.homeLive != null ? g.homeLive : (g.homeScore || 0);
    const as = g.awayLive != null ? g.awayLive : (g.awayScore || 0);
    const done = !!(g.winner && g.winner !== "UNDECIDED");
    const started = hs > 0 || as > 0;
    const homeWon = done && g.winner === "HOME";
    const awayWon = done && g.winner === "AWAY";

    // Both teams in this ESPN game happen to be each other's Cup opponent?
    // Then this single game decides a quarterfinal outright.
    const isCupGame = alive[g.homeTeamId] && alive[g.awayTeamId]
      && (cup.qf || []).some((m) =>
        (m.teamA.teamId === g.homeTeamId && m.teamB.teamId === g.awayTeamId)
        || (m.teamA.teamId === g.awayTeamId && m.teamB.teamId === g.homeTeamId));

    const row = (id, pts, proj, win, lose) => `<div class="w2-grow${win ? " win" : ""}${lose ? " lose" : ""}">
      <span class="w2-gname">${escHtml(nameAt(id, season))}`
      + `${seedOf[id] ? ` <span class="w2-cuptag">#${seedOf[id]}</span>` : ""}</span>
      <span class="w2-gpts">${pts.toFixed(2)}</span>
      <span class="w2-gproj">${proj != null ? proj.toFixed(1) : "&mdash;"}</span>
    </div>`;

    return `<div class="w2-game">
      <div class="w2-gtop">
        <span>Game ${i + 1} &middot; Week ${week}</span>
        <span class="${isCupGame ? "w2-cuptag" : ""}">${
          done ? "Final" : started ? "Live" : "Pregame"
        }${isCupGame ? " &middot; Cup QF" : ""}</span>
      </div>
      ${row(g.awayTeamId, as, g.awayProjected, awayWon, homeWon)}
      ${row(g.homeTeamId, hs, g.homeProjected, homeWon, awayWon)}
    </div>`;
  }).join("");

  const finals = games.filter((g) => g.winner && g.winner !== "UNDECIDED").length;
  el.innerHTML = `<div class="sb-head">Week ${week} &middot; ${finals} of ${games.length} final${freshnessLabel()}</div>`
    + `<div class="w2-sb">${cards}</div>`
    + '<p class="note">Left column is live points, right column is ESPN\'s projected final. '
    + 'A <span style="color:#A16207">#n</span> beside a name is that manager\'s Hawkins Cup seed &mdash; '
    + 'no number means they were eliminated in Week 1.</p>';
}

/*
 * Week 1, final. The permanent record of how the Cup field got cut: every
 * score, the head-to-head result, and the seed it earned. Reads seasonMatchups
 * so it survives the league moving on to later weeks.
 */
function renderWeek1Results(data) {
  // Two mounts: the Week 2 page's recap, and the Week 1 page's own board
  // (which renderScoreboard used to own and was about to mislabel).
  const targets = ["week1-results", "week1-scoreboard"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  if (!targets.length) return;
  const el = { set innerHTML(v) { targets.forEach((t) => { t.innerHTML = v; }); } };

  const live = data.live || {};
  const season = live.season;
  const nameAt = data.managerNameAt;

  let games = (live.seasonMatchups || []).filter((g) => g.matchupPeriodId === 1);
  if (!games.length) {
    games = (live.currentWeekMatchups || []).filter((g) => g.matchupPeriodId === 1);
  }
  if (!games.length) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + 'Week 1 results load from ESPN once the week is on file.</p>';
    return;
  }

  const rows = [];
  games.forEach((g) => {
    const hs = g.homeScore != null && g.homeScore > 0
      ? g.homeScore : (g.homeLive || 0);
    const as = g.awayScore != null && g.awayScore > 0
      ? g.awayScore : (g.awayLive || 0);
    rows.push({ teamId: g.homeTeamId, pts: hs, won: hs > as });
    rows.push({ teamId: g.awayTeamId, pts: as, won: as > hs });
  });
  rows.sort((a, b) => b.pts - a.pts);

  const SPOTS = 8;
  const cut = rows[SPOTS - 1] ? rows[SPOTS - 1].pts : 0;
  const firstOut = rows[SPOTS] ? rows[SPOTS].pts : 0;

  const body = rows.map((r, i) => {
    const inField = i < SPOTS;
    const divider = i === SPOTS
      ? `<div class="w1r-cut"><span>Cut line &mdash; ${cut.toFixed(2)} `
        + `&middot; missed by ${(cut - firstOut).toFixed(2)}</span></div>`
      : "";
    return divider + `<div class="w1r-row${inField ? "" : " out"}">
      <span class="w1r-seed">${inField ? i + 1 : "&mdash;"}</span>
      <span class="w1r-mgr">${escHtml(nameAt(r.teamId, season))}</span>
      <span class="w1r-pts">${r.pts.toFixed(2)}</span>
      <span class="w1r-rec">${r.won ? "W" : "L"}</span>
      <span class="w1r-tag">${inField ? "SEEDED" : "ELIMINATED"}</span>
    </div>`;
  }).join("");

  // Count the actual crossovers rather than asserting a number. The first
  // draft of this line claimed "four managers won and still missed" — in the
  // real Week 1 that number was ZERO, and two managers lost and got in. Any
  // hardcoded figure here is a sentence that goes stale or was never true.
  const wonAndMissed = rows.filter((r, i) => r.won && i >= SPOTS).length;
  const lostAndMade = rows.filter((r, i) => !r.won && i < SPOTS).length;
  const plural = (n, s) => `${n} manager${n === 1 ? "" : "s"} ${n === 1 ? s[0] : s[1]}`;
  const crossovers = [];
  if (lostAndMade) crossovers.push(plural(lostAndMade, ["lost", "lost"]) + " their matchup and still got in");
  if (wonAndMissed) crossovers.push(plural(wonAndMissed, ["won", "won"]) + " theirs and still missed");

  el.innerHTML = `<div class="w1r-list">
      <div class="w1r-row head"><span class="w1r-seed">Seed</span>
      <span class="w1r-mgr">Manager</span><span class="w1r-pts">Week 1</span>
      <span class="w1r-rec">H2H</span><span class="w1r-tag">Cup</span></div>
      ${body}
    </div>`
    + '<p class="note">Seeds are Week 1 points, nothing else &mdash; the head-to-head '
    + 'column is there to show how little it mattered. '
    + (crossovers.length
        ? crossovers.join(", and ").replace(/^./, (c) => c.toUpperCase()) + "."
        : "Every Cup seed also won their matchup this time &mdash; that will not hold.")
    + "</p>";
}

/* ===========================================================================
 * PATH TO THE PLAYOFFS
 *
 * Two questions, answered separately because they are different questions:
 *
 *   DETERMINISTIC  — what is still arithmetically possible? Win out and you
 *                    finish on X. Lose out and you finish on Y. If your best
 *                    case cannot catch the sixth seed's worst case, you are
 *                    mathematically out, and that is a fact rather than a
 *                    projection.
 *   PROBABILISTIC  — given how everyone actually scores, how often do you make
 *                    it? Monte Carlo over the remaining fixtures, each team
 *                    drawn from its own season mean and standard deviation,
 *                    so a volatile team gets credit for its upside.
 *
 * Seeding follows the league's rule: record first, points-for as the
 * tiebreaker. Six of twelve advance.
 * =========================================================================== */
const PLAYOFF_SPOTS = 6;

function computePlayoffPath(data, sims) {
  const live = data.live || {};
  const season = live.season;
  const sched = (live.fullSchedule && live.fullSchedule.length)
    ? live.fullSchedule : (live.seasonMatchups || []);
  const reg = sched.filter((g) => (g.playoffTierType || "NONE") === "NONE");
  if (!reg.length) return null;
  const done = reg.filter((g) => g.winner && g.winner !== "UNDECIDED");
  const left = reg.filter((g) => !g.winner || g.winner === "UNDECIDED");
  if (!done.length) return null;

  const teams = [...new Set(done.flatMap((g) => [g.homeTeamId, g.awayTeamId]))];
  const rec = {}, scores = {};
  teams.forEach((t) => { rec[t] = { w: 0, l: 0, pf: 0 }; scores[t] = []; });
  done.forEach((g) => {
    rec[g.homeTeamId].pf += g.homeScore; rec[g.awayTeamId].pf += g.awayScore;
    scores[g.homeTeamId].push(g.homeScore); scores[g.awayTeamId].push(g.awayScore);
    if (g.homeScore > g.awayScore) { rec[g.homeTeamId].w++; rec[g.awayTeamId].l++; }
    else if (g.homeScore < g.awayScore) { rec[g.awayTeamId].w++; rec[g.homeTeamId].l++; }
  });

  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const mu = {}, sd = {};
  teams.forEach((t) => {
    mu[t] = mean(scores[t]);
    const m = mu[t];
    sd[t] = scores[t].length > 1
      ? Math.sqrt(mean(scores[t].map((s) => (s - m) * (s - m)))) : 20;
  });

  const gamesLeft = {}; teams.forEach((t) => { gamesLeft[t] = 0; });
  left.forEach((g) => { gamesLeft[g.homeTeamId]++; gamesLeft[g.awayTeamId]++; });

  // ---- deterministic envelope -------------------------------------------
  const envelope = {};
  teams.forEach((t) => {
    envelope[t] = { maxW: rec[t].w + gamesLeft[t], minW: rec[t].w };
  });
  // The sixth seed's floor: the 6th-best "minimum wins" across the league.
  const floors = teams.map((t) => envelope[t].minW).sort((a, b) => b - a);
  const sixthFloor = floors[PLAYOFF_SPOTS - 1] ?? 0;
  const ceilings = teams.map((t) => envelope[t].maxW).sort((a, b) => b - a);
  const sixthCeiling = ceilings[PLAYOFF_SPOTS - 1] ?? 0;

  // ---- Monte Carlo -------------------------------------------------------
  const N = sims || 20000;
  let seed = 20261202;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const gauss = () => {
    const u = rnd() || 1e-9, v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const made = {}, seedSum = {}, byeCount = {};
  teams.forEach((t) => { made[t] = 0; seedSum[t] = 0; byeCount[t] = 0; });

  for (let i = 0; i < N; i++) {
    const w = {}, pf = {};
    teams.forEach((t) => { w[t] = rec[t].w; pf[t] = rec[t].pf; });
    left.forEach((g) => {
      const hs = mu[g.homeTeamId] + gauss() * sd[g.homeTeamId];
      const as = mu[g.awayTeamId] + gauss() * sd[g.awayTeamId];
      pf[g.homeTeamId] += hs; pf[g.awayTeamId] += as;
      if (hs >= as) w[g.homeTeamId]++; else w[g.awayTeamId]++;
    });
    const order = teams.slice().sort((a, b) => (w[b] - w[a]) || (pf[b] - pf[a]));
    order.forEach((t, idx) => {
      seedSum[t] += idx + 1;
      if (idx < PLAYOFF_SPOTS) made[t]++;
      if (idx < 2) byeCount[t]++;   // top two typically get a first-round bye
    });
  }

  const rows = teams.map((t) => ({
    teamId: t, w: rec[t].w, l: rec[t].l, pf: rec[t].pf,
    gamesLeft: gamesLeft[t],
    maxW: envelope[t].maxW, minW: envelope[t].minW,
    odds: made[t] / N, avgSeed: seedSum[t] / N, byeOdds: byeCount[t] / N,
    ppg: mu[t], sd: sd[t],
    // Clinched if even losing out keeps you ahead of the 6th-place ceiling;
    // eliminated if winning out cannot reach the 6th-place floor.
    clinched: envelope[t].minW > sixthCeiling
      || (made[t] / N) >= 0.9995,
    eliminated: envelope[t].maxW < sixthFloor || (made[t] / N) <= 0.0005,
  })).sort((a, b) => (b.odds - a.odds) || (b.w - a.w) || (b.pf - a.pf));

  return { season, rows, gamesRemaining: left.length,
    weeksLeft: [...new Set(left.map((g) => g.matchupPeriodId))].sort((a, b) => a - b),
    spots: PLAYOFF_SPOTS, sims: N,
    remainingByTeam: (() => {
      const m = {}; teams.forEach((t) => { m[t] = []; });
      left.sort((a, b) => a.matchupPeriodId - b.matchupPeriodId).forEach((g) => {
        m[g.homeTeamId].push({ wk: g.matchupPeriodId, opp: g.awayTeamId });
        m[g.awayTeamId].push({ wk: g.matchupPeriodId, opp: g.homeTeamId });
      });
      return m;
    })() };
}

function renderPlayoffPath(data) {
  const el = document.getElementById("playoff-path");
  if (!el) return;
  const p = computePlayoffPath(data);
  if (!p) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "The playoff picture appears once games have been played.</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const nm = (id) => escHtml(nameAt(id, p.season));
  const pct = (v) => v >= 0.9995 ? "&gt;99.9%" : v <= 0.0005 ? "&lt;0.1%"
    : (v * 100).toFixed(1) + "%";

  const rows = p.rows.map((r, i) => {
    const cut = i === p.spots
      ? `<div class="pp-cut"><span>Playoff cut &mdash; top ${p.spots}</span></div>` : "";
    const state = r.clinched ? '<span class="pp-tag in">Clinched</span>'
      : r.eliminated ? '<span class="pp-tag out">Eliminated</span>'
      : r.odds >= 0.75 ? '<span class="pp-tag likely">Strong</span>'
      : r.odds >= 0.35 ? '<span class="pp-tag bubble">Bubble</span>'
      : '<span class="pp-tag longshot">Long shot</span>';
    const rem = (p.remainingByTeam[r.teamId] || [])
      .map((g) => `wk${g.wk} ${nm(g.opp)}`).join(" &middot; ") || "&mdash;";
    return cut + `<div class="pp-row${i < p.spots ? "" : " out"}">
      <span class="pp-rank">${i + 1}</span>
      <span class="pp-mgr">${nm(r.teamId)}</span>
      <span class="pp-rec">${r.w}&ndash;${r.l}</span>
      <span class="pp-bar"><span class="pp-fill" style="width:${Math.round(r.odds * 100)}%"></span></span>
      <span class="pp-odds">${pct(r.odds)}</span>
      <span class="pp-range">${r.minW}&ndash;${r.maxW}</span>
      <span class="pp-seed">${r.avgSeed.toFixed(1)}</span>
      <span class="pp-state">${state}</span>
      <span class="pp-rem">${rem}</span>
    </div>`;
  }).join("");

  const bubble = p.rows.filter((r) => !r.clinched && !r.eliminated);
  const inCount = p.rows.filter((r) => r.clinched).length;
  const outCount = p.rows.filter((r) => r.eliminated).length;

  el.innerHTML = `<div class="pp-head">${p.weeksLeft.length} week${p.weeksLeft.length === 1 ? "" : "s"}`
    + ` left &middot; ${p.gamesRemaining} games &middot; ${p.sims.toLocaleString()} simulations`
    + freshnessLabel() + `</div>
    <div class="pp-list">
      <div class="pp-row head"><span class="pp-rank">#</span><span class="pp-mgr">Manager</span>
        <span class="pp-rec">W&ndash;L</span><span class="pp-bar"></span>
        <span class="pp-odds">Make</span><span class="pp-range">Win Range</span>
        <span class="pp-seed">Avg Seed</span><span class="pp-state">Status</span>
        <span class="pp-rem">Remaining</span></div>
      ${rows}
    </div>
    <p class="note"><strong>Win Range</strong> is arithmetic, not a projection: lose out
    and win out. <strong>Make</strong> comes from ${p.sims.toLocaleString()} simulations of
    the remaining ${p.gamesRemaining} games, each team drawn from its own scoring average
    and volatility &mdash; so a wild team gets credit for its ceiling.
    ${inCount ? `<strong>${inCount}</strong> clinched. ` : ""}
    ${outCount ? `<strong>${outCount}</strong> eliminated. ` : ""}
    <strong>${bubble.length}</strong> still live for
    ${p.spots - inCount} remaining spot${p.spots - inCount === 1 ? "" : "s"}.
    Seeding is record first, points-for as the tiebreaker.</p>`;
}

/* ===========================================================================
 * SCHEDULE SWAP — "what would your record be with his schedule?"
 *
 * Fantasy records are badly polluted by who you happened to draw each week.
 * The all-play column on the standings hints at it; this answers it directly.
 *
 * For manager M running manager S's schedule: in each week, take the opponent
 * S actually faced and compare M's real score that week against that
 * opponent's real score. One wrinkle that has to be handled or the whole
 * table is subtly wrong: when S's opponent in some week IS M, M cannot play
 * himself, so he inherits S as the opponent instead. Every manager therefore
 * plays exactly the same number of games under every schedule.
 *
 * The diagonal is each manager's real record, which doubles as a correctness
 * check — if the diagonal doesn't reproduce the actual standings, the
 * calculation is broken.
 * =========================================================================== */
function computeScheduleSwap(data) {
  const live = data.live || {};
  const season = live.season;
  const played = (live.seasonMatchups || []).filter((g) =>
    (g.playoffTierType || "NONE") === "NONE" && g.winner && g.winner !== "UNDECIDED");
  if (!played.length) return null;

  // week -> teamId -> score, and week -> teamId -> opponentId
  const score = {}, opp = {};
  played.forEach((g) => {
    const w = g.matchupPeriodId;
    (score[w] = score[w] || {})[g.homeTeamId] = g.homeScore;
    score[w][g.awayTeamId] = g.awayScore;
    (opp[w] = opp[w] || {})[g.homeTeamId] = g.awayTeamId;
    opp[w][g.awayTeamId] = g.homeTeamId;
  });
  const weeks = Object.keys(score).map(Number).sort((a, b) => a - b);
  const teams = [...new Set(played.flatMap((g) => [g.homeTeamId, g.awayTeamId]))]
    .sort((a, b) => a - b);

  const grid = {};
  teams.forEach((m) => {
    grid[m] = {};
    teams.forEach((s) => {
      let w = 0, l = 0, t = 0;
      weeks.forEach((wk) => {
        const mine = score[wk][m];
        if (mine == null) return;
        let o = opp[wk][s];
        if (o == null) return;
        if (o === m) o = s;             // can't play yourself — inherit the owner
        const theirs = score[wk][o];
        if (theirs == null) return;
        if (mine > theirs) w++; else if (mine < theirs) l++; else t++;
      });
      grid[m][s] = { w, l, t };
    });
  });

  // Actual record, straight from the games, to validate the diagonal.
  const actual = {};
  teams.forEach((m) => { actual[m] = { w: 0, l: 0, t: 0 }; });
  played.forEach((g) => {
    const h = actual[g.homeTeamId], a = actual[g.awayTeamId];
    if (g.homeScore === g.awayScore) { h.t++; a.t++; }
    else if (g.homeScore > g.awayScore) { h.w++; a.l++; }
    else { a.w++; h.l++; }
  });
  let diagonalOk = true;
  teams.forEach((m) => {
    const d = grid[m][m], a = actual[m];
    if (d.w !== a.w || d.l !== a.l) diagonalOk = false;
  });

  // Best and worst schedule each manager could have had.
  const rows = teams.map((m) => {
    const runs = teams.map((s) => ({ s, ...grid[m][s] }));
    runs.sort((x, y) => (y.w - x.w) || (x.l - y.l));
    const best = runs[0], worst = runs[runs.length - 1];
    const avg = runs.reduce((a, r) => a + r.w, 0) / runs.length;
    return { teamId: m, actual: actual[m], best, worst, avgWins: avg,
      luck: actual[m].w - avg };
  });
  rows.sort((a, b) => (b.actual.w - a.actual.w) || (b.luck - a.luck));

  return { teams, grid, rows, weeks: weeks.length, season, diagonalOk };
}

function renderScheduleSwap(data) {
  const el = document.getElementById("schedule-swap");
  if (!el) return;
  const s = computeScheduleSwap(data);
  if (!s) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "This table appears once games have been played.</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const short = (id) => escHtml(nameAt(id, s.season)).split(" ").pop();

  const head = `<div class="sw-row head"><span class="sw-mgr">Record with &rarr;</span>`
    + s.teams.map((t) => `<span class="sw-c">${short(t)}</span>`).join("")
    + `<span class="sw-c sw-sum">Best</span><span class="sw-c sw-sum">Worst</span></div>`;

  const body = s.rows.map((r) => {
    const cells = s.teams.map((t) => {
      const g = s.grid[r.teamId][t];
      const own = t === r.teamId;
      const d = g.w - r.actual.w;
      const cls = own ? " own" : d > 0 ? " up" : d < 0 ? " down" : "";
      return `<span class="sw-c${cls}" title="${escHtml(nameAt(r.teamId, s.season))} with `
        + `${escHtml(nameAt(t, s.season))}'s schedule: ${g.w}-${g.l}">${g.w}&ndash;${g.l}</span>`;
    }).join("");
    return `<div class="sw-row">
      <span class="sw-mgr">${escHtml(nameAt(r.teamId, s.season))}
        <b>${r.actual.w}&ndash;${r.actual.l}</b></span>
      ${cells}
      <span class="sw-c sw-sum">${r.best.w}&ndash;${r.best.l}</span>
      <span class="sw-c sw-sum">${r.worst.w}&ndash;${r.worst.l}</span>
    </div>`;
  }).join("");

  // Who gained and lost most from their own draw.
  const byLuck = s.rows.slice().sort((a, b) => b.luck - a.luck);
  const lucky = byLuck[0], unlucky = byLuck[byLuck.length - 1];
  const swing = s.rows.map((r) => ({ ...r, range: r.best.w - r.worst.w }))
    .sort((a, b) => b.range - a.range)[0];

  el.innerHTML = `<div class="sw-head">${s.season} &middot; through ${s.weeks} weeks`
    + ` &middot; every manager under every schedule${freshnessLabel()}</div>`
    + `<div class="sw-wrap"><div class="sw-grid">${head}${body}</div></div>`
    + `<p class="note">Read across: <strong>${escHtml(nameAt(s.rows[0].teamId, s.season))}</strong>'s
      row is his record playing each manager's schedule. The shaded diagonal is his real
      record. <span class="sw-key up">Green</span> means that schedule would have been kinder
      than his own, <span class="sw-key down">red</span> harsher.
      <strong>${escHtml(nameAt(lucky.teamId, s.season))}</strong> gained the most from his draw
      (${lucky.actual.w} wins vs ${lucky.avgWins.toFixed(1)} average across all schedules);
      <strong>${escHtml(nameAt(unlucky.teamId, s.season))}</strong> lost the most
      (${unlucky.actual.w} vs ${unlucky.avgWins.toFixed(1)}).
      <strong>${escHtml(nameAt(swing.teamId, s.season))}</strong> is the most
      schedule-dependent &mdash; ${swing.worst.w} to ${swing.best.w} wins depending on
      whose slate he runs.</p>`
    + (s.diagonalOk ? "" : '<p class="note" style="border-left-color:#B3261E">'
        + "<strong>Check failed:</strong> the diagonal does not reproduce the real standings, "
        + "so this table is not trustworthy. Treat it as broken rather than surprising.</p>");
}

/* ===========================================================================
 * WEEKLY POWER RANKINGS
 *
 * Record alone is a bad ranking in a league where a third of outcomes are the
 * schedule. This blends three things that are all visible and checkable, and
 * shows the components so nobody has to take the number on faith:
 *
 *   50%  all-play win rate to date  — how you'd do against the whole league
 *   30%  season points per game     — sustained scoring
 *   20%  last three weeks PPG       — current form
 *
 * Each component is converted to a 0-100 scale across the league that week,
 * so the blend is of like with like. Recomputed from scratch for every week,
 * which is what makes the movement column meaningful.
 * =========================================================================== */
function computePowerRankings(data) {
  const live = data.live || {};
  const season = live.season;
  const played = (live.seasonMatchups || []).filter((g) =>
    (g.playoffTierType || "NONE") === "NONE" && g.winner && g.winner !== "UNDECIDED");
  if (!played.length) return null;

  const byWeek = {};
  played.forEach((g) => {
    (byWeek[g.matchupPeriodId] = byWeek[g.matchupPeriodId] || []).push(g);
  });
  const weeks = Object.keys(byWeek).map(Number).sort((a, b) => a - b);
  const teams = [...new Set(played.flatMap((g) => [g.homeTeamId, g.awayTeamId]))];

  const scale = (vals) => {
    const lo = Math.min(...vals), hi = Math.max(...vals);
    return (v) => (hi === lo ? 50 : ((v - lo) / (hi - lo)) * 100);
  };

  const snapshots = weeks.map((upto) => {
    const upToWeeks = weeks.filter((w) => w <= upto);
    const scores = {}, apw = {}, apl = {};
    teams.forEach((t) => { scores[t] = []; apw[t] = 0; apl[t] = 0; });
    upToWeeks.forEach((w) => {
      const wk = [];
      byWeek[w].forEach((g) => {
        wk.push([g.homeTeamId, g.homeScore], [g.awayTeamId, g.awayScore]);
        scores[g.homeTeamId].push(g.homeScore);
        scores[g.awayTeamId].push(g.awayScore);
      });
      wk.forEach(([id, pts]) => wk.forEach(([oid, opts]) => {
        if (id === oid) return;
        if (pts > opts) apw[id]++; else if (pts < opts) apl[id]++;
      }));
    });
    const live3 = {};
    teams.forEach((t) => {
      const last = scores[t].slice(-3);
      live3[t] = last.length ? last.reduce((a, b) => a + b, 0) / last.length : 0;
    });
    const ppg = {};
    teams.forEach((t) => {
      ppg[t] = scores[t].length ? scores[t].reduce((a, b) => a + b, 0) / scores[t].length : 0;
    });
    const apPct = {};
    teams.forEach((t) => {
      const n = apw[t] + apl[t]; apPct[t] = n ? apw[t] / n : 0;
    });
    const sAp = scale(teams.map((t) => apPct[t]));
    const sPpg = scale(teams.map((t) => ppg[t]));
    const s3 = scale(teams.map((t) => live3[t]));
    const rows = teams.map((t) => ({
      teamId: t,
      power: 0.5 * sAp(apPct[t]) + 0.3 * sPpg(ppg[t]) + 0.2 * s3(live3[t]),
      apPct: apPct[t], apW: apw[t], apL: apl[t], ppg: ppg[t], last3: live3[t],
    })).sort((a, b) => b.power - a.power);
    rows.forEach((r, i) => { r.rank = i + 1; });
    return { week: upto, rows };
  });

  // Attach movement vs the previous week.
  snapshots.forEach((snap, i) => {
    if (!i) { snap.rows.forEach((r) => { r.move = 0; r.prev = null; }); return; }
    const prev = {};
    snapshots[i - 1].rows.forEach((r) => { prev[r.teamId] = r.rank; });
    snap.rows.forEach((r) => {
      r.prev = prev[r.teamId] ?? null;
      r.move = r.prev == null ? 0 : r.prev - r.rank;
    });
  });

  return { season, weeks, snapshots, latest: snapshots[snapshots.length - 1] };
}

function renderPowerRankings(data) {
  const el = document.getElementById("power-rankings");
  if (!el) return;
  const p = computePowerRankings(data);
  if (!p) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Power rankings appear once games have been played.</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const L = p.latest;
  const arrow = (m) => m > 0 ? `<span class="pr-up">&#9650;${m}</span>`
    : m < 0 ? `<span class="pr-down">&#9660;${-m}</span>`
    : `<span class="pr-flat">&ndash;</span>`;

  const rows = L.rows.map((r) => `<div class="pr-row">
      <span class="pr-rank">${r.rank}</span>
      <span class="pr-move">${arrow(r.move)}</span>
      <span class="pr-mgr">${escHtml(nameAt(r.teamId, p.season))}</span>
      <span class="pr-bar"><span class="pr-fill" style="width:${Math.max(2, r.power).toFixed(0)}%"></span></span>
      <span class="pr-score">${r.power.toFixed(1)}</span>
      <span class="pr-c">${r.apW}&ndash;${r.apL}</span>
      <span class="pr-c">${r.ppg.toFixed(1)}</span>
      <span class="pr-c">${r.last3.toFixed(1)}</span>
    </div>`).join("");

  const risers = L.rows.filter((r) => r.move > 0).sort((a, b) => b.move - a.move)[0];
  const fallers = L.rows.filter((r) => r.move < 0).sort((a, b) => a.move - b.move)[0];

  el.innerHTML = `<div class="pr-head">Week ${L.week} &middot; recomputed from scratch each week`
    + freshnessLabel() + `</div>
    <div class="pr-list">
      <div class="pr-row head"><span class="pr-rank">#</span><span class="pr-move"></span>
        <span class="pr-mgr">Manager</span><span class="pr-bar"></span>
        <span class="pr-score">Power</span><span class="pr-c">All&ndash;Play</span>
        <span class="pr-c">PPG</span><span class="pr-c">Last 3</span></div>
      ${rows}
    </div>
    <p class="note">Power is <strong>50% all-play win rate</strong>, <strong>30% season
    points per game</strong>, <strong>20% last-three-week scoring</strong>, each scaled
    0&ndash;100 across the league so the pieces are comparable. The arrow is movement since
    last week.${risers ? ` Biggest riser: <strong>${escHtml(nameAt(risers.teamId, p.season))}</strong>
    (+${risers.move}).` : ""}${fallers ? ` Biggest faller:
    <strong>${escHtml(nameAt(fallers.teamId, p.season))}</strong> (${fallers.move}).` : ""}</p>`;
}

/* ===========================================================================
 * FULL-SEASON RESULTS
 *
 * The Schedule Book held fourteen hand-written preview cards with preseason
 * betting lines and storylines — written in August, never updated, and
 * carrying no results at all. Twelve weeks of actual football had happened
 * and the page could not tell you a single final score.
 *
 * This renders every week from the live fixture list: real scores, winners,
 * margins, and a short read on each week. The preview cards stay below as
 * period colour; this is the record.
 * =========================================================================== */
function computeSeasonResults(data) {
  const live = data.live || {};
  const season = live.season;
  const sched = (live.fullSchedule && live.fullSchedule.length)
    ? live.fullSchedule
    : (live.seasonMatchups || []);
  const reg = sched.filter((g) => (g.playoffTierType || "NONE") === "NONE");
  if (!reg.length) return null;

  const byWeek = {};
  reg.forEach((g) => { (byWeek[g.matchupPeriodId] = byWeek[g.matchupPeriodId] || []).push(g); });

  const weeks = Object.keys(byWeek).map(Number).sort((a, b) => a - b).map((wk) => {
    const games = byWeek[wk].map((g) => {
      const done = !!(g.winner && g.winner !== "UNDECIDED");
      const hs = g.homeScore || 0, as = g.awayScore || 0;
      return { ...g, done, hs, as,
        margin: done ? Math.abs(hs - as) : null,
        total: done ? hs + as : null,
        winnerId: !done ? null : (hs === as ? null : (hs > as ? g.homeTeamId : g.awayTeamId)),
        loserId:  !done ? null : (hs === as ? null : (hs > as ? g.awayTeamId : g.homeTeamId)) };
    });
    const played = games.filter((g) => g.done);
    let high = null, low = null, blowout = null, nailbiter = null;
    played.forEach((g) => {
      [[g.homeTeamId, g.hs], [g.awayTeamId, g.as]].forEach(([id, pts]) => {
        if (!high || pts > high.pts) high = { teamId: id, pts };
        if (!low || pts < low.pts) low = { teamId: id, pts };
      });
      if (!blowout || g.margin > blowout.margin) blowout = g;
      if (!nailbiter || g.margin < nailbiter.margin) nailbiter = g;
    });
    return { week: wk, games, played: played.length, total: games.length,
      high, low, blowout, nailbiter,
      avg: played.length
        ? played.reduce((a, g) => a + g.total, 0) / (played.length * 2) : null };
  });

  const complete = weeks.filter((w) => w.played === w.total && w.total > 0);
  return { season, weeks,
    lastComplete: complete.length ? complete[complete.length - 1].week : 0,
    // Season-wide superlatives, for the header strip.
    best: weeks.reduce((b, w) => (w.high && (!b || w.high.pts > b.pts))
      ? { ...w.high, week: w.week } : b, null),
    worst: weeks.reduce((b, w) => (w.low && (!b || w.low.pts < b.pts))
      ? { ...w.low, week: w.week } : b, null),
    biggest: weeks.reduce((b, w) => (w.blowout && (!b || w.blowout.margin > b.margin))
      ? { ...w.blowout, week: w.week } : b, null),
    closest: weeks.reduce((b, w) => (w.nailbiter && (!b || w.nailbiter.margin < b.margin))
      ? { ...w.nailbiter, week: w.week } : b, null) };
}

function renderSeasonResults(data) {
  const el = document.getElementById("season-results");
  if (!el) return;
  const s = computeSeasonResults(data);
  if (!s) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Results appear here as weeks are played.</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const nm = (id) => escHtml(nameAt(id, s.season));
  const f = (v) => (v == null ? "&mdash;" : v.toFixed(2));
  const curWeek = (data.live && data.live.currentMatchupPeriod) || s.lastComplete;

  const weekBlocks = s.weeks.map((w) => {
    const open = w.week === s.lastComplete || w.week === curWeek;
    const rows = w.games.map((g) => {
      const hw = g.winnerId === g.homeTeamId, aw = g.winnerId === g.awayTeamId;
      return `<div class="fr-game${g.done ? "" : " pending"}">
        <span class="fr-team${aw ? " win" : hw ? " lose" : ""}">${nm(g.awayTeamId)}</span>
        <span class="fr-score${aw ? " win" : ""}">${g.done ? f(g.as) : "&ndash;"}</span>
        <span class="fr-at">${g.done ? "FINAL" : "vs"}</span>
        <span class="fr-score${hw ? " win" : ""}">${g.done ? f(g.hs) : "&ndash;"}</span>
        <span class="fr-team fr-right${hw ? " win" : aw ? " lose" : ""}">${nm(g.homeTeamId)}</span>
        <span class="fr-marg">${g.done ? (g.margin < 1 ? "&lt;1" : g.margin.toFixed(1)) : ""}</span>
      </div>`;
    }).join("");
    const note = w.played
      ? `<div class="fr-wknote">High <b>${nm(w.high.teamId)} ${w.high.pts.toFixed(2)}</b>`
        + ` &middot; Low <b>${nm(w.low.teamId)} ${w.low.pts.toFixed(2)}</b>`
        + ` &middot; Avg <b>${w.avg.toFixed(1)}</b>`
        + (w.nailbiter && w.nailbiter.margin < 10
            ? ` &middot; Closest <b>${w.nailbiter.margin.toFixed(2)}</b>` : "")
        + `</div>` : "";
    return `<details class="fr-week"${open ? " open" : ""}>
      <summary><span class="fr-wk">Week ${w.week}</span>
        <span class="fr-wkstate">${w.played === w.total ? "Complete"
          : w.played ? `${w.played}/${w.total} final` : "Upcoming"}</span></summary>
      <div class="fr-games">${rows}</div>${note}
    </details>`;
  }).join("");

  const sup = (label, body) => `<div class="fr-sup"><span>${label}</span><b>${body}</b></div>`;
  const strip = s.best ? `<div class="fr-strip">
      ${sup("Highest Week", `${nm(s.best.teamId)} ${s.best.pts.toFixed(2)} <i>wk ${s.best.week}</i>`)}
      ${sup("Lowest Week", `${nm(s.worst.teamId)} ${s.worst.pts.toFixed(2)} <i>wk ${s.worst.week}</i>`)}
      ${sup("Biggest Blowout", `${s.biggest.margin.toFixed(1)} <i>wk ${s.biggest.week}</i>`)}
      ${sup("Closest Game", `${s.closest.margin.toFixed(2)} <i>wk ${s.closest.week}</i>`)}
    </div>` : "";

  el.innerHTML = `<div class="fr-head">${s.season} &middot; Weeks 1&ndash;${s.weeks.length}`
    + ` &middot; ${s.lastComplete} complete${freshnessLabel()}</div>`
    + strip + `<div class="fr-list">${weekBlocks}</div>`;
}

/* ===========================================================================
 * CURRENT-SEASON STANDINGS
 *
 * The Manager Stats page was a hand-written 2023-2025 table and nothing else.
 * Nine weeks into 2026 it still showed no games from this season at all, so
 * "manager stats haven't updated in weeks" was literally true — there was
 * nothing there to update.
 *
 * Everything here is derived from the same match list Elo uses, so the two
 * cannot drift: if the standings say 7-1, Elo saw 7-1. Record and points come
 * from ESPN's own standings block where available, and are recomputed from
 * the match list when it isn't, with the two cross-checked.
 * =========================================================================== */
function computeSeasonTable(data) {
  const live = data.live || {};
  const season = live.season;
  if (!season) return null;

  // Recompute from games so the table can be checked against ESPN's own
  // standings rather than trusting one source blindly.
  const played = (live.seasonMatchups || []).filter((g) =>
    (g.playoffTierType || "NONE") === "NONE"
    && g.winner && g.winner !== "UNDECIDED");
  const tally = {};
  const touch = (id) => (tally[id] = tally[id]
    || { teamId: id, w: 0, l: 0, t: 0, pf: 0, pa: 0, g: 0, scores: [] });
  played.forEach((m) => {
    const h = touch(m.homeTeamId), a = touch(m.awayTeamId);
    h.pf += m.homeScore; h.pa += m.awayScore; h.g++; h.scores.push(m.homeScore);
    a.pf += m.awayScore; a.pa += m.homeScore; a.g++; a.scores.push(m.awayScore);
    if (m.homeScore === m.awayScore) { h.t++; a.t++; }
    else if (m.homeScore > m.awayScore) { h.w++; a.l++; }
    else { a.w++; h.l++; }
  });
  const rows = Object.values(tally);
  if (!rows.length) return null;

  // All-play record: how you'd have done against the whole league each week.
  // Strips schedule luck out, which is the single most useful thing a fantasy
  // standings table can show and the thing ESPN never displays.
  const byWeek = {};
  played.forEach((m) => {
    (byWeek[m.matchupPeriodId] = byWeek[m.matchupPeriodId] || [])
      .push([m.homeTeamId, m.homeScore], [m.awayTeamId, m.awayScore]);
  });
  rows.forEach((r) => { r.apW = 0; r.apL = 0; });
  Object.values(byWeek).forEach((week) => {
    week.forEach(([id, score]) => {
      const r = tally[id]; if (!r) return;
      week.forEach(([oid, oscore]) => {
        if (oid === id) return;
        if (score > oscore) r.apW++; else if (score < oscore) r.apL++;
      });
    });
  });

  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  rows.forEach((r) => {
    r.ppg = r.g ? r.pf / r.g : 0;
    r.diff = r.pf - r.pa;
    const mu = r.scores.length ? mean(r.scores) : 0;
    r.sd = r.scores.length > 1
      ? Math.sqrt(mean(r.scores.map((s) => (s - mu) * (s - mu)))) : 0;
    r.best = r.scores.length ? Math.max(...r.scores) : 0;
    r.worst = r.scores.length ? Math.min(...r.scores) : 0;
    r.apPct = (r.apW + r.apL) ? r.apW / (r.apW + r.apL) : 0;
    // Luck: actual win rate minus the rate the scores deserved.
    r.luck = r.g ? (r.w / r.g) - r.apPct : 0;
  });

  // Cross-check against ESPN's standings block. A mismatch means one of the
  // two is wrong and the page should say so rather than pick a winner.
  const espn = {};
  (live.standings || []).forEach((s) => { espn[s.teamId] = s; });
  let disagreements = 0;
  rows.forEach((r) => {
    const e = espn[r.teamId];
    if (!e) return;
    if (e.wins !== r.w || e.losses !== r.l) { r.mismatch = `ESPN ${e.wins}-${e.losses}`; disagreements++; }
  });

  rows.sort((a, b) => (b.w - a.w) || (b.pf - a.pf));
  const weeks = Object.keys(byWeek).map(Number).sort((a, b) => a - b);
  return { rows, season, disagreements,
    throughWeek: weeks.length ? weeks[weeks.length - 1] : 0,
    gamesPlayed: played.length,
    leaguePPG: rows.length ? mean(rows.map((r) => r.ppg)) : 0 };
}

function renderSeasonTable(data) {
  const el = document.getElementById("season-table");
  if (!el) return;
  const s = computeSeasonTable(data);
  if (!s) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "This season's table appears once games have been played.</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const PLAYOFF = 6;   // league takes six
  const fmt = (v, d) => v.toFixed(d == null ? 2 : d);

  const rows = s.rows.map((r, i) => {
    const cut = i === PLAYOFF
      ? '<div class="st-cut"><span>Playoff cut line &mdash; top ' + PLAYOFF + ' make it</span></div>' : "";
    const luckCls = r.luck > 0.12 ? " lucky" : r.luck < -0.12 ? " unlucky" : "";
    return cut + `<div class="st-row${i < PLAYOFF ? "" : " out"}">
      <span class="st-rank">${i + 1}</span>
      <span class="st-mgr">${escHtml(nameAt(r.teamId, s.season))}${
        r.mismatch ? ` <span class="st-flag" title="disagrees with ESPN">!</span>` : ""}</span>
      <span class="st-rec">${r.w}&ndash;${r.l}${r.t ? "&ndash;" + r.t : ""}</span>
      <span class="st-n">${fmt(r.pf)}</span>
      <span class="st-n st-ppg">${fmt(r.ppg, 1)}</span>
      <span class="st-n st-diff${r.diff >= 0 ? " pos" : " neg"}">${r.diff >= 0 ? "+" : ""}${fmt(r.diff, 1)}</span>
      <span class="st-n st-sd">${fmt(r.sd, 1)}</span>
      <span class="st-ap">${r.apW}&ndash;${r.apL}</span>
      <span class="st-luck${luckCls}">${r.luck >= 0 ? "+" : ""}${(r.luck * 100).toFixed(0)}</span>
    </div>`;
  }).join("");

  // The two managers the all-play record disagrees with hardest.
  const byLuck = s.rows.slice().sort((a, b) => b.luck - a.luck);
  const lucky = byLuck[0], unlucky = byLuck[byLuck.length - 1];

  el.innerHTML = `<div class="st-head">${s.season} &middot; through Week ${s.throughWeek}`
    + ` &middot; ${s.gamesPlayed} games${freshnessLabel()}</div>
    <div class="st-list">
      <div class="st-row head"><span class="st-rank"></span><span class="st-mgr">Manager</span>
        <span class="st-rec">W&ndash;L</span><span class="st-n">PF</span>
        <span class="st-n st-ppg">PPG</span><span class="st-n st-diff">Diff</span>
        <span class="st-n st-sd">SD</span><span class="st-ap">All&ndash;Play</span>
        <span class="st-luck">Luck</span></div>
      ${rows}
    </div>
    <p class="note"><strong>All&ndash;Play</strong> is your record if you had played every
    other manager every week &mdash; it strips out who the schedule happened to give you.
    <strong>Luck</strong> is actual win rate minus all-play win rate, in points: positive
    means the schedule has been kind.
    ${lucky && unlucky && lucky.luck > 0.05 ? `<strong>${escHtml(nameAt(lucky.teamId, s.season))}</strong>
      has gotten the most from it; <strong>${escHtml(nameAt(unlucky.teamId, s.season))}</strong>
      the least.` : ""}
    <strong>SD</strong> is week-to-week scoring volatility &mdash; low is consistent.</p>`
    + (s.disagreements
        ? `<p class="note" style="border-left-color:#B3261E"><strong>${s.disagreements}
           record${s.disagreements === 1 ? "" : "s"} disagree with ESPN's own standings.</strong>
           This table is recomputed from the game results; a mismatch usually means the
           snapshot is mid-update. Flagged with <span class="st-flag">!</span> above.</p>`
        : "");
}

/*
 * The week panel's own headings and copy.
 *
 * This used to be hand-written markup that said "Week 2" and described the
 * quarterfinals. That is correct for seven days and wrong forever after, and
 * rewriting it every Tuesday is how a site quietly starts lying. The panel
 * now names itself from the live matchup period and the Cup schedule.
 */
function renderWeekHeader(data) {
  const live = data.live || {};
  const wk = live.currentMatchupPeriod || 1;
  const cfg = (window.LEAGUE_CONFIG && window.LEAGUE_CONFIG.cupSchedule) || [];
  const entry = cfg.filter((e) => e.week === wk)[0];
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };

  set("wkTabLabel", "Week " + wk);
  set("wkTitle", entry ? `Week ${wk} &middot; ${entry.round}` : `Week ${wk}`);
  set("wkKicker", entry
    ? `Hawkins Cup ${entry.round} &middot; ${entry.label}`
    : `Week ${wk} &middot; Regular Season`);

  const cup = data.hawkinsCup || (window.B12Live && window.B12Live.hawkinsCup);
  const alive = cup && cup.status === "determined" && entry
    ? (entry.round === "Final" ? 2 : entry.round === "Semifinals" ? 4 : 8)
    : null;

  if (entry && alive) {
    set("wkHeadline", alive === 2 ? "Two Left. One Cup."
      : alive === 4 ? "Four Left. Two Survive."
      : "Eight Left. Four Survive.");
    set("wkCopy", `<strong>${alive} teams still alive.</strong> Your Week ${wk} score is your `
      + `${entry.round.replace(/s$/, "").toLowerCase()} score &mdash; there is no second lineup. `
      + `Your Cup opponent is your <strong>seed</strong> opponent, not necessarily the team `
      + `ESPN has you playing, so you can win your matchup and still be knocked out.`);
  } else {
    set("wkHeadline", `Week ${wk}`);
    set("wkCopy", "The Hawkins Cup is decided. What is left is the regular season, "
      + "the playoff race, and pride.");
  }

  const tab = document.querySelector('[data-tab="thisweek"].tab');
  if (tab) tab.textContent = "Week " + wk;
}

/* ===========================================================================
 * STRENGTH OF SCHEDULE
 *
 * Replaces a static preseason table whose "Avg Opp" numbers (4.49 to 4.98)
 * were a projection made before a single game was played, and which had not
 * moved since.
 *
 * The metric here is deliberately boring and checkable: the average
 * points-per-game scored by the opponents you face, using each opponent's
 * own season-to-date scoring. Split into what you have already survived and
 * what is still coming, because those answer different questions.
 *
 * Two honesty constraints:
 *  - An opponent's PPG EXCLUDES the games they played against you. Otherwise
 *    a manager who gets blown out drags down their own opponent rating, which
 *    would make a brutal schedule look easy.
 *  - Early in the season these averages are built on very few games and swing
 *    hard. The renderer says how many, rather than implying more precision
 *    than two weeks of football can support.
 * =========================================================================== */
function computeSOS(data) {
  const live = data.live || {};
  const season = live.season;
  const period = live.currentMatchupPeriod || 1;
  const sched = (live.fullSchedule && live.fullSchedule.length)
    ? live.fullSchedule
    : (live.seasonMatchups || []).concat(live.currentWeekMatchups || []);
  if (!sched.length) return null;

  const reg = sched.filter((g) => (g.playoffTierType || "NONE") === "NONE");
  const played = reg.filter((g) => g.winner && g.winner !== "UNDECIDED");
  if (!played.length) return null;

  // teamId -> [{ opp, pts }] for games already played
  const byTeam = {};
  const push = (id, opp, pts) => { (byTeam[id] = byTeam[id] || []).push({ opp, pts }); };
  played.forEach((g) => {
    push(g.homeTeamId, g.awayTeamId, g.homeScore);
    push(g.awayTeamId, g.homeTeamId, g.awayScore);
  });

  // An opponent's PPG, ignoring whatever they scored against `exclude`.
  const ppgExcluding = (teamId, exclude) => {
    const rows = (byTeam[teamId] || []).filter((r) => r.opp !== exclude);
    if (!rows.length) return null;
    return rows.reduce((a, r) => a + r.pts, 0) / rows.length;
  };

  const ids = Object.keys(byTeam).map(Number);
  const leagueAvg = played.reduce((a, g) => a + g.homeScore + g.awayScore, 0)
    / (played.length * 2);

  const out = ids.map((id) => {
    const faced = (byTeam[id] || []).map((r) => ppgExcluding(r.opp, id))
      .filter((v) => v != null);
    const remainingOpps = reg
      .filter((g) => (!g.winner || g.winner === "UNDECIDED")
        && (g.homeTeamId === id || g.awayTeamId === id))
      .map((g) => (g.homeTeamId === id ? g.awayTeamId : g.homeTeamId));
    const ahead = remainingOpps.map((o) => ppgExcluding(o, id)).filter((v) => v != null);
    const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
    return {
      teamId: id,
      played: (byTeam[id] || []).length,
      facedPPG: mean(faced),
      aheadPPG: mean(ahead),
      remaining: remainingOpps.length,
      ownPPG: mean((byTeam[id] || []).map((r) => r.pts)),
    };
  });

  out.forEach((r) => {
    r.facedDiff = r.facedPPG == null ? null : r.facedPPG - leagueAvg;
    r.aheadDiff = r.aheadPPG == null ? null : r.aheadPPG - leagueAvg;
  });
  // Hardest road ahead first — that's the actionable ordering.
  out.sort((a, b) => (b.aheadPPG || 0) - (a.aheadPPG || 0));

  /*
   * How far "ahead" actually reaches, stated rather than assumed.
   *
   * This only spans the rest of the season when live.fullSchedule is present.
   * That field comes from espn_pull.py (and is refreshed by the browser poll);
   * if an older snapshot is being served, the only unplayed games on hand are
   * the CURRENT week, and "Ahead" quietly means "next opponent" while looking
   * exactly like a rest-of-season number. Measure the span so the renderer can
   * say which one the reader is looking at.
   */
  const futureWeeks = new Set();
  reg.forEach((g) => {
    if (!g.winner || g.winner === "UNDECIDED") futureWeeks.add(g.matchupPeriodId);
  });
  const weeks = [...futureWeeks].sort((a, b) => a - b);
  return { rows: out, leagueAvg, period, season,
    gamesPlayed: played.length, totalGames: reg.length,
    aheadFrom: weeks[0], aheadTo: weeks[weeks.length - 1],
    aheadWeeks: weeks.length,
    // One unplayed week on the books means we're looking at a partial schedule.
    partialSchedule: weeks.length <= 1 };
}

function renderSOS(data) {
  // Two mounts: the current-week panel and the Schedule Book, where it
  // replaced a static preseason projection.
  const targets = ["sos-live", "sos-live-2"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  if (!targets.length) return;
  const el = { set innerHTML(v) { targets.forEach((t) => { t.innerHTML = v; }); } };
  const s = computeSOS(data);
  if (!s) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Strength of schedule becomes meaningful once games have been played. "
      + "It appears here after Week 1.</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const label = (d) => d == null ? "&mdash;"
    : d >= 6 ? "Brutal" : d >= 2 ? "Tough" : d >= -2 ? "Average"
    : d >= -6 ? "Friendly" : "Cakewalk";
  const cls = (d) => d == null ? "" : d >= 2 ? " hard" : d <= -2 ? " easy" : "";

  const rows = s.rows.map((r, i) => `<div class="sos2-row">
    <span class="sos2-rank">${i + 1}</span>
    <span class="sos2-mgr">${escHtml(nameAt(r.teamId, s.season))}</span>
    <span class="sos2-n${cls(r.facedDiff)}">${r.facedPPG != null ? r.facedPPG.toFixed(1) : "&mdash;"}</span>
    <span class="sos2-n${cls(r.aheadDiff)}">${r.aheadPPG != null ? r.aheadPPG.toFixed(1) : "&mdash;"}</span>
    <span class="sos2-d${cls(r.aheadDiff)}">${r.aheadDiff == null ? "&mdash;"
      : (r.aheadDiff >= 0 ? "+" : "") + r.aheadDiff.toFixed(1)}</span>
    <span class="sos2-tag${cls(r.aheadDiff)}">${label(r.aheadDiff)}</span>
  </div>`).join("");

  const wk = s.period;
  el.innerHTML = `<div class="sos2-head">Through Week ${wk - 1} &middot; league average `
    + `${s.leagueAvg.toFixed(1)} pts/game${freshnessLabel()}</div>
    <div class="sos2-list">
      <div class="sos2-row head"><span class="sos2-rank"></span><span class="sos2-mgr">Manager</span>
      <span class="sos2-n">Faced</span><span class="sos2-n">Ahead</span>
      <span class="sos2-d">vs Avg</span><span class="sos2-tag">${s.partialSchedule ? "Next Up" : "Road Ahead"}</span></div>
      ${rows}
    </div>
    <p class="note">Average points per game scored by the opponents you play, using each
    opponent's own scoring so far. <strong>Faced</strong> is the schedule you have already
    survived; <strong>Ahead</strong> is ${s.partialSchedule
      ? `<strong>Week ${s.aheadFrom} only</strong>`
      : `every remaining regular-season game, <strong>Weeks ${s.aheadFrom}&ndash;${s.aheadTo}</strong>`}.
    An opponent's average excludes whatever they scored against <em>you</em> &mdash;
    otherwise losing badly would make your own schedule look easy. Built on
    ${s.gamesPlayed} of ${s.totalGames} games, so treat early-season gaps of a point or
    two as noise.</p>`
    + (s.partialSchedule
        ? '<p class="note" style="border-left-color:#B3261E">Only the current week’s '
          + 'fixtures are on file, so <strong>Ahead is next week, not the rest of the '
          + 'season</strong>. The full fixture list arrives with the next data pull.</p>'
        : "");
}

document.addEventListener("DOMContentLoaded", () => {
  loadB12Live()
    .then((data) => {
      renderEloColumn(data);
      renderEloLeaderboard(data);
      renderScoreboard(data);
      renderDraftBoard(data);
      renderDraftTrends(data);
      renderCupQualification(data);
      renderWeek1Results(data);
      // Both of these want data.hawkinsCup, which hawkins-cup.js sets from its
      // own b12live:ready listener. That listener already ran synchronously
      // inside loadB12Live()'s dispatchEvent, before this .then() — so the
      // bracket exists by now. renderCupScoreboard falls back to computing it
      // itself if that ever stops being true.
      renderCupScoreboard(data);
      renderWeek2(data);
      renderWeekHeader(data);
      renderSOS(data);
      renderSeasonTable(data);
      renderSeasonResults(data);
      renderPlayoffPath(data);
      renderPowerRankings(data);
      renderScheduleSwap(data);
      startEspnPolling();   // upgrade from the 30-min snapshot to 45-second live
      renderRostersPage(data);
    })
    .catch((err) => console.error("B12Live load failed:", err));
});
