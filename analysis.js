/*
 * Deep-dive analysis — Big 12 Fantasy Football
 *
 * Lineup mistakes, trade impact, draft grades, awards, the what-if machine
 * and manager profiles. Kept out of data.js because all six share one
 * expensive data source and data.js is already the busiest file on the site.
 *
 * THE DATA SOURCE, AND WHY IT IS FETCHED HERE RATHER THAN COMMITTED:
 *
 * Every feature below needs per-week, per-player detail — who was started,
 * who sat, and what each of them actually scored. espn_data.json carries only
 * the current week's rosters, so that history has to come from ESPN directly:
 * one mBoxscore request per scoring period. That is a dozen-odd requests, so
 * it is done lazily (first time something needs it) and cached for the
 * session. It also means these sections keep working when the nightly pull is
 * broken, which it has been for long stretches this season.
 *
 * Load AFTER data.js — it uses escHtml(), freshnessLabel() and B12Live.
 */

/* ---------------------------------------------------------------- slots --- */
const SLOT = { QB: 0, RB: 2, WR: 4, TE: 6, DST: 16, K: 17, BENCH: 20, IR: 21, FLEX: 23 };
const BENCH_SLOTS = new Set([SLOT.BENCH, SLOT.IR]);
const POS_BY_ID = { 1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "DST" };

// The starting lineup this league runs, in fill order. Restrictive slots are
// filled first and FLEX last, which is what makes the greedy fill optimal:
// FLEX draws from the same RB/WR/TE pool, so giving it the best leftover
// cannot be improved on by rearranging the dedicated slots.
const LINEUP = [
  { slot: SLOT.QB, n: 1 }, { slot: SLOT.TE, n: 1 }, { slot: SLOT.DST, n: 1 },
  { slot: SLOT.K, n: 1 }, { slot: SLOT.RB, n: 2 }, { slot: SLOT.WR, n: 2 },
  { slot: SLOT.FLEX, n: 1 },
];
const STARTER_COUNT = LINEUP.reduce((a, s) => a + s.n, 0);   // 9

/**
 * Best legal lineup from a roster, respecting each player's eligibleSlots.
 * Returns { points, starters:[player], bench:[player] }.
 */
function optimalLineup(players) {
  const pool = players.slice().sort((a, b) => (b.pts || 0) - (a.pts || 0));
  const used = new Set();
  const starters = [];
  LINEUP.forEach(({ slot, n }) => {
    let filled = 0;
    for (const p of pool) {
      if (filled >= n) break;
      if (used.has(p)) continue;
      const elig = p.eligibleSlots || [];
      if (!elig.includes(slot)) continue;
      used.add(p); starters.push({ ...p, assigned: slot }); filled++;
    }
  });
  const bench = pool.filter((p) => !used.has(p));
  return {
    points: starters.reduce((a, p) => a + (p.pts || 0), 0),
    starters, bench,
  };
}

/* ------------------------------------------------- weekly data loading --- */
const WEEKLY = { byWeek: null, loading: null, error: null, through: 0 };

function espnBoxscoreUrl(season, period, leagueId) {
  return `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}`
    + `/segments/0/leagues/${leagueId}?view=mBoxscore&view=mRoster&scoringPeriodId=${period}`;
}

/**
 * Fetch every completed week's rosters once. Resolves to byWeek[wk][teamId]
 * = array of players with their lineup slot and that week's actual points.
 */
async function ensureWeeklyData(data) {
  if (WEEKLY.byWeek) return WEEKLY.byWeek;
  if (WEEKLY.loading) return WEEKLY.loading;
  const live = (data && data.live) || {};
  const season = live.season;
  const leagueId = live.leagueId || ESPN_LEAGUE;
  const through = Math.max(1, (live.currentMatchupPeriod || 1));
  WEEKLY.loading = (async () => {
    const byWeek = {};
    for (let wk = 1; wk <= through; wk++) {
      try {
        const res = await fetch(espnBoxscoreUrl(season, wk, leagueId), { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const json = await res.json();
        const w = {};
        (json.teams || []).forEach((t) => {
          w[t.id] = ((t.roster && t.roster.entries) || []).map((e) => {
            const p = e.playerPoolEntry.player;
            const act = (p.stats || []).find((s) =>
              s.scoringPeriodId === wk && s.statSourceId === 0 && s.statSplitTypeId === 1);
            const prj = (p.stats || []).find((s) =>
              s.scoringPeriodId === wk && s.statSourceId === 1 && s.statSplitTypeId === 1);
            return {
              id: p.id, name: p.fullName,
              pos: POS_BY_ID[p.defaultPositionId] || "?",
              eligibleSlots: p.eligibleSlots || [],
              slot: e.lineupSlotId,
              started: e.lineupSlotId != null && !BENCH_SLOTS.has(e.lineupSlotId),
              pts: act && act.appliedTotal != null ? Math.round(act.appliedTotal * 100) / 100 : 0,
              proj: prj && prj.appliedTotal != null ? Math.round(prj.appliedTotal * 100) / 100 : null,
            };
          });
        });
        byWeek[wk] = w;
      } catch (err) {
        console.warn(`weekly data: week ${wk} failed (${err.message})`);
      }
    }
    WEEKLY.byWeek = byWeek;
    WEEKLY.through = through;
    return byWeek;
  })();
  return WEEKLY.loading;
}

/*
 * Last-resort name lookup.
 *
 * Draft names resolve in three tiers, because each one leaves a residue:
 *   1. espn_pull.py, against CURRENT rosters  — misses anyone since dropped
 *      (48 of 192 picks this season)
 *   2. the weekly boxscores fetched above     — recovers 45 of those 48
 *   3. this, ESPN's public athlete endpoint   — gets the rest
 *
 * The final three were drafted and dropped before Week 1 ever ran, so they
 * appear on no roster in any week. This endpoint is keyed purely by athlete
 * id and does not care whether anyone rosters them, which is exactly what is
 * needed. It is a different host to the fantasy API; a failure here is not
 * fatal, the pick simply stays labelled.
 */
const NAME_CACHE = {};
async function resolvePlayerNames(ids) {
  const out = {};
  const todo = ids.filter((id) => id != null && !NAME_CACHE[id]);
  for (const id of todo) {
    try {
      const r = await fetch(
        `https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/athletes/${id}`
        + "?lang=en&region=us", { cache: "force-cache" });
      if (!r.ok) continue;
      const d = await r.json();
      const name = d.fullName || d.displayName;
      if (name) NAME_CACHE[id] = { name, pos: (d.position || {}).abbreviation || "?" };
    } catch (e) { /* leave it unresolved; the pick keeps its slot */ }
  }
  ids.forEach((id) => { if (NAME_CACHE[id]) out[id] = NAME_CACHE[id]; });
  return out;
}

/* =========================================================================
 * LINEUP MISTAKES
 *
 * For every manager, every completed week: what they actually started versus
 * the best legal lineup available from the roster they had. The gap is points
 * left on the bench.
 *
 * The number that matters is not the gap itself — everyone leaves points on
 * the bench, it is unavoidable in hindsight. It is the subset of weeks where
 * the gap CHANGED THE RESULT: the optimal lineup would have beaten that
 * week's actual opponent score and the real lineup did not. Those are wins
 * thrown away, and they are counted separately from the noise.
 * ========================================================================= */
function computeLineupMistakes(data, byWeek) {
  const live = data.live || {};
  const season = live.season;
  const played = (live.seasonMatchups || []).filter((g) =>
    (g.playoffTierType || "NONE") === "NONE" && g.winner && g.winner !== "UNDECIDED");
  if (!played.length || !byWeek) return null;

  const oppScore = {};   // week -> teamId -> opponent's score
  played.forEach((g) => {
    (oppScore[g.matchupPeriodId] = oppScore[g.matchupPeriodId] || {});
    oppScore[g.matchupPeriodId][g.homeTeamId] = g.awayScore;
    oppScore[g.matchupPeriodId][g.awayTeamId] = g.homeScore;
  });

  const perManager = {}, allMistakes = [];
  Object.keys(oppScore).map(Number).sort((a, b) => a - b).forEach((wk) => {
    const roster = byWeek[wk];
    if (!roster) return;
    Object.keys(roster).map(Number).forEach((tid) => {
      const players = roster[tid];
      if (!players || players.length < STARTER_COUNT) return;
      const started = players.filter((p) => p.started);
      if (started.length !== STARTER_COUNT) return;   // mid-week snapshot, skip
      const actual = started.reduce((a, p) => a + p.pts, 0);
      const best = optimalLineup(players);
      const gap = best.points - actual;
      const opp = oppScore[wk][tid];
      if (opp == null) return;
      const won = actual > opp, couldHaveWon = best.points > opp;
      const costWin = !won && couldHaveWon;

      const m = (perManager[tid] = perManager[tid] || {
        teamId: tid, weeks: 0, totalGap: 0, winsLost: 0, worst: null, efficiency: 0,
        actualTotal: 0, optimalTotal: 0 });
      m.weeks++; m.totalGap += gap; m.actualTotal += actual; m.optimalTotal += best.points;
      if (costWin) m.winsLost++;

      // The single worst call that week: the benched player who most
      // outscored a starter he was eligible to replace.
      const benchBest = players.filter((p) => !p.started)
        .sort((a, b) => b.pts - a.pts)[0];
      let swap = null;
      if (benchBest) {
        const replaceable = started
          .filter((s) => (benchBest.eligibleSlots || []).includes(s.slot))
          .sort((a, b) => a.pts - b.pts)[0];
        if (replaceable && benchBest.pts > replaceable.pts) {
          swap = { benched: benchBest, started: replaceable,
            diff: benchBest.pts - replaceable.pts };
        }
      }
      const entry = { teamId: tid, week: wk, actual, optimal: best.points, gap,
        opp, won, couldHaveWon, costWin, swap };
      if (!m.worst || gap > m.worst.gap) m.worst = entry;
      if (gap > 0.01) allMistakes.push(entry);
    });
  });

  const rows = Object.values(perManager).map((m) => ({
    ...m,
    avgGap: m.weeks ? m.totalGap / m.weeks : 0,
    efficiency: m.optimalTotal ? m.actualTotal / m.optimalTotal : 1,
  })).sort((a, b) => (b.winsLost - a.winsLost) || (b.totalGap - a.totalGap));

  const costly = allMistakes.filter((m) => m.costWin)
    .sort((a, b) => (a.optimal - a.opp) - (b.optimal - b.opp));
  const biggest = allMistakes.slice().sort((a, b) => b.gap - a.gap);

  return { season, rows, costly, biggest,
    totalWinsLost: rows.reduce((a, r) => a + r.winsLost, 0),
    weeksCovered: WEEKLY.through };
}

function renderLineupMistakes(data, byWeek) {
  const el = document.getElementById("lineup-mistakes");
  if (!el) return;
  const s = computeLineupMistakes(data, byWeek);
  if (!s) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Lineup analysis loads from ESPN&hellip;</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const nm = (id) => escHtml(nameAt(id, s.season));

  const rows = s.rows.map((r, i) => `<div class="lm-row">
      <span class="lm-rank">${i + 1}</span>
      <span class="lm-mgr">${nm(r.teamId)}</span>
      <span class="lm-n${r.winsLost ? " bad" : ""}">${r.winsLost}</span>
      <span class="lm-n">${r.totalGap.toFixed(1)}</span>
      <span class="lm-n">${r.avgGap.toFixed(1)}</span>
      <span class="lm-bar"><span class="lm-fill" style="width:${(r.efficiency * 100).toFixed(1)}%"></span></span>
      <span class="lm-eff">${(r.efficiency * 100).toFixed(1)}%</span>
    </div>`).join("");

  const worst = s.costly.slice(0, 6).map((m) => {
    const miss = (m.opp - m.actual);
    return `<div class="lm-case">
      <div class="lm-case-top"><b>${nm(m.teamId)}</b> &middot; Week ${m.week}
        <span class="lm-case-tag">lost by ${miss.toFixed(2)}</span></div>
      <div class="lm-case-body">Started <b>${m.actual.toFixed(2)}</b>, best available was
        <b>${m.optimal.toFixed(2)}</b> &mdash; enough to beat ${m.opp.toFixed(2)}.
        ${m.swap ? `Left <b>${escHtml(m.swap.benched.name)}</b> (${m.swap.benched.pts.toFixed(1)})
          on the bench for <b>${escHtml(m.swap.started.name)}</b>
          (${m.swap.started.pts.toFixed(1)}) &mdash; a ${m.swap.diff.toFixed(1)}-point
          swing on its own.` : ""}</div>
    </div>`;
  }).join("");

  const top = s.rows[0];
  el.innerHTML = `<div class="lm-head">${s.weeksCovered} weeks analysed &middot; actual vs best
      legal lineup${freshnessLabel()}</div>
    <div class="lm-list">
      <div class="lm-row head"><span class="lm-rank">#</span><span class="lm-mgr">Manager</span>
        <span class="lm-n">Wins Lost</span><span class="lm-n">Pts Left</span>
        <span class="lm-n">Per Wk</span><span class="lm-bar"></span>
        <span class="lm-eff">Efficiency</span></div>
      ${rows}
    </div>
    <p class="note"><strong>Wins Lost</strong> counts only weeks where the best legal lineup
    would have won and the actual lineup lost &mdash; not every point left on the bench, which
    is unavoidable in hindsight. <strong>Efficiency</strong> is actual points as a share of
    optimal. The league has thrown away <strong>${s.totalWinsLost}</strong> wins this season.
    ${top && top.winsLost ? `<strong>${nm(top.teamId)}</strong> leads with ${top.winsLost}.` : ""}</p>
    ${worst ? `<div class="lm-cases"><div class="lm-cases-h">The ones that actually cost a win</div>${worst}</div>` : ""}`;
}

/* =========================================================================
 * TRADE IMPACT
 *
 * Trades come from trades_2026.json, transcribed from the league's own trade
 * map, because ESPN does not expose the contents of executed trades — every
 * TRADE line-item in the API sits inside a CANCELED proposal.
 *
 * For each player in a deal: points per game BEFORE the trade, points per
 * game AFTER it, and how many games the acquiring manager actually STARTED
 * him. That last column is the one that separates a good trade from a good
 * player — acquiring a stud and benching him is not a win.
 * ========================================================================= */
function computeTradeImpact(data, byWeek, trades) {
  if (!byWeek || !trades || !trades.trades) return null;
  const live = data.live || {};
  const season = live.season;
  const ids = trades._teamIds || {};

  // name -> { week -> {pts, started, teamId} }
  const log = {};
  Object.keys(byWeek).map(Number).sort((a, b) => a - b).forEach((wk) => {
    Object.keys(byWeek[wk]).forEach((tid) => {
      byWeek[wk][tid].forEach((p) => {
        (log[p.name] = log[p.name] || {})[wk] = {
          pts: p.pts, started: p.started, teamId: Number(tid), pos: p.pos };
      });
    });
  });

  const analysed = trades.trades.map((t) => {
    const aId = ids[t.a], bId = ids[t.b];
    const wk = t.week;
    const side = (players, toTeam) => players.map((name) => {
      const hist = log[name] || {};
      const weeks = Object.keys(hist).map(Number).sort((x, y) => x - y);
      // Split on the trade week when known; otherwise on the first week the
      // player appears on the acquiring roster.
      let cut = wk;
      if (cut == null) {
        const firstWith = weeks.find((w) => hist[w].teamId === toTeam);
        cut = firstWith != null ? firstWith : weeks[0];
      }
      const before = weeks.filter((w) => w < cut);
      const after = weeks.filter((w) => w >= cut);
      const avg = (ws) => ws.length ? ws.reduce((a, w) => a + hist[w].pts, 0) / ws.length : null;
      const startedFor = after.filter((w) => hist[w].teamId === toTeam && hist[w].started).length;
      const ptsFor = after.filter((w) => hist[w].teamId === toTeam)
        .reduce((a, w) => a + (hist[w].started ? hist[w].pts : 0), 0);
      return { name, pos: (hist[weeks[0]] || {}).pos || "?",
        beforePPG: avg(before), afterPPG: avg(after),
        gamesAfter: after.length, startedFor, startedPts: ptsFor,
        delta: (avg(before) != null && avg(after) != null) ? avg(after) - avg(before) : null };
    });
    const aGot = side(t.aGot, aId), bGot = side(t.bGot, bId);
    const val = (arr) => arr.reduce((acc, p) => acc + p.startedPts, 0);
    return { ...t, aId, bId, aGot, bGot,
      aValue: val(aGot), bValue: val(bGot), net: val(aGot) - val(bGot) };
  });

  const decided = analysed.filter((t) => (t.aValue + t.bValue) > 0);
  const best = decided.slice().sort((a, b) => Math.abs(b.net) - Math.abs(a.net))[0];
  const closest = decided.slice().sort((a, b) => Math.abs(a.net) - Math.abs(b.net))[0];

  // Per-manager trade ledger: points started from players acquired, minus
  // points started by players given away (for their new team).
  const ledger = {};
  analysed.forEach((t) => {
    [[t.aId, t.aGot, t.bGot], [t.bId, t.bGot, t.aGot]].forEach(([id, got, gave]) => {
      if (id == null) return;
      const L = (ledger[id] = ledger[id] || { teamId: id, trades: 0, gained: 0, lost: 0 });
      L.trades++;
      L.gained += got.reduce((a, p) => a + p.startedPts, 0);
      L.lost += gave.reduce((a, p) => a + p.startedPts, 0);
    });
  });
  const ledgerRows = Object.values(ledger)
    .map((L) => ({ ...L, net: L.gained - L.lost }))
    .sort((a, b) => b.net - a.net);

  return { season, trades: analysed, best, closest, ledgerRows };
}

function renderTrades(data, impact) {
  const el = document.getElementById("trade-ledger");
  if (!el) return;
  if (!impact) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Trade analysis loads from ESPN&hellip;</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const nm = (id) => escHtml(nameAt(id, impact.season));
  const f = (v, d) => v == null ? "&mdash;" : v.toFixed(d == null ? 1 : d);

  const side = (mgrName, got, value) => `<div class="tr-side">
      <div class="tr-mgr">${escHtml(mgrName)}<span class="tr-val">${value.toFixed(1)} pts started</span></div>
      ${got.map((p) => `<div class="tr-p">
        <span class="tr-pn">${escHtml(p.name)}<i>${p.pos}</i></span>
        <span class="tr-ppg">${f(p.beforePPG)}</span>
        <span class="tr-arrow">&rarr;</span>
        <span class="tr-ppg${p.delta != null && p.delta > 0 ? " up" : p.delta != null && p.delta < 0 ? " down" : ""}">${f(p.afterPPG)}</span>
        <span class="tr-gs">${p.startedFor}/${p.gamesAfter}</span>
      </div>`).join("")}
    </div>`;

  const cards = impact.trades.map((t) => {
    const winner = t.net > 0 ? t.a : t.net < 0 ? t.b : null;
    const tag = t.net === 0 ? "" :
      `<span class="tr-tag">${escHtml(winner)} +${Math.abs(t.net).toFixed(1)}</span>`;
    const isBest = impact.best && t.n === impact.best.n;
    return `<article class="tr-card${isBest ? " best" : ""}">
      <div class="tr-top"><span class="tr-n">Trade ${t.n}${t.week ? ` &middot; wk ${t.week}` : ""}</span>${tag}</div>
      <div class="tr-body">${side(t.a, t.aGot, t.aValue)}${side(t.b, t.bGot, t.bValue)}</div>
    </article>`;
  }).join("");

  const led = impact.ledgerRows.map((L, i) => `<div class="tr-lrow">
      <span class="tr-lrank">${i + 1}</span>
      <span class="tr-lmgr">${nm(L.teamId)}</span>
      <span class="tr-ln">${L.trades}</span>
      <span class="tr-ln">${L.gained.toFixed(1)}</span>
      <span class="tr-ln">${L.lost.toFixed(1)}</span>
      <span class="tr-ln${L.net >= 0 ? " up" : " down"}">${L.net >= 0 ? "+" : ""}${L.net.toFixed(1)}</span>
    </div>`).join("");

  const b = impact.best;
  el.innerHTML = `<div class="tr-head">${impact.trades.length} trades${freshnessLabel()}</div>
    ${b ? `<div class="tr-verdict"><b>Most lopsided:</b> Trade ${b.n} &mdash;
      ${escHtml(b.net > 0 ? b.a : b.b)} came out
      <b>${Math.abs(b.net).toFixed(1)} points</b> ahead on what each side actually started.
      ${impact.closest && impact.closest.n !== b.n
        ? `<b>Fairest:</b> Trade ${impact.closest.n}, separated by
           ${Math.abs(impact.closest.net).toFixed(1)}.` : ""}</div>` : ""}
    <div class="tr-ledger">
      <div class="tr-lrow head"><span class="tr-lrank">#</span><span class="tr-lmgr">Manager</span>
        <span class="tr-ln">Trades</span><span class="tr-ln">Gained</span>
        <span class="tr-ln">Gave Up</span><span class="tr-ln">Net</span></div>
      ${led}
    </div>
    <div class="tr-grid">${cards}</div>
    <p class="note">Each player shows <strong>points per game before the trade &rarr; after</strong>,
    and <strong>games started</strong> for the manager who acquired him. Value is measured in
    points <em>actually started</em>, not points scored &mdash; trading for a stud and benching
    him is not a win. Trades are transcribed from the league's own trade map; ESPN's API does
    not expose the contents of completed trades.</p>`;
}

/* =========================================================================
 * DRAFT GRADES AND STEALS
 *
 * A pick is judged against what the slot was worth, not against the field.
 * Expected points at pick N come from the league's own draft: fit a curve to
 * (pick number -> season points) across all 192 picks, and a pick's value is
 * how far above or below that curve it landed. That way "steal" means beat
 * the expectation for where he was taken, which is the only fair standard.
 * ========================================================================= */
function computeDraftGrades(data, byWeek, extraNames) {
  const live = data.live || {};
  const picks = live.draftPicks || [];
  if (!picks.length || !byWeek) return null;
  const season = live.season;

  /*
   * NAME RESOLUTION, AND WHY IT IS DONE HERE RATHER THAN TRUSTED.
   *
   * espn_pull.py resolves draft picks against the CURRENT rosters, so any
   * player drafted and later dropped comes back with a null name. That is 48
   * of 192 picks this season — a quarter of the draft. The first version of
   * this function filtered those out, which silently graded every manager on
   * three-quarters of their picks and understated anyone who churned their
   * roster. Aidan Goss was missing rounds 6, 10, 14 and 15.
   *
   * The weekly boxscores fetched above cover every roster in every week, so
   * they recover 45 of the 48. The last three were dropped before Week 1 ever
   * ran and appear nowhere; they keep their slot and are labelled, because a
   * draft board that renumbers itself is worse than one with a gap in it.
   *
   * Points are keyed by playerId, not name — two players can share a name,
   * and a pick with no name would otherwise silently match nothing.
   */
  const nameById = {}, posById = {};
  Object.keys(byWeek).forEach((wk) => {
    Object.keys(byWeek[wk]).forEach((tid) => {
      byWeek[wk][tid].forEach((p) => {
        if (p.id != null && !nameById[p.id]) { nameById[p.id] = p.name; posById[p.id] = p.pos; }
      });
    });
  });

  // Season totals, keyed by playerId.
  const total = {}, startedPts = {}, games = {};
  Object.keys(byWeek).forEach((wk) => {
    Object.keys(byWeek[wk]).forEach((tid) => {
      byWeek[wk][tid].forEach((p) => {
        total[p.id] = (total[p.id] || 0) + p.pts;
        if (p.started) {
          startedPts[p.id] = (startedPts[p.id] || 0) + p.pts;
          games[p.id] = (games[p.id] || 0) + 1;
        }
      });
    });
  });

  let recovered = 0, unresolved = 0;
  const rows = picks.map((pk) => {
    const pid = pk.playerId;
    let name = pk.name, pos = pk.pos;
    if (!name && nameById[pid]) { name = nameById[pid]; pos = posById[pid]; recovered++; }
    if (!name && extraNames && extraNames[pid]) {
      name = extraNames[pid].name; pos = extraNames[pid].pos; recovered++;
    }
    const missing = !name;
    if (missing) unresolved++;
    return {
      pick: pk.overallPickNumber, round: pk.round, teamId: pk.teamId,
      playerId: pid,
      name: name || "Dropped before Week 1",
      pos: pos || "\u2014",
      missing,
      points: total[pid] || 0,
      started: startedPts[pid] || 0,
      gamesStarted: games[pid] || 0,
    };
  }).sort((a, b) => a.pick - b.pick);
  if (!rows.length) return null;

  /*
   * Expected points by pick. The curve is the league's own draft: take the
   * median return of the picks around each slot, which resists a single bust
   * defining its neighbourhood. A pick's value is how far it beat that.
   *
   * Unidentifiable picks are held out of the window. They score 0 by
   * definition, so leaving them in would drag the whole curve down and make
   * every nearby pick look like a steal.
   */
  const W = 12;
  const expected = rows.map((_, i) => {
    const lo = Math.max(0, i - W), hi = Math.min(rows.length, i + W + 1);
    const slice = rows.slice(lo, hi).filter((r) => !r.missing)
      .map((r) => r.points).sort((a, b) => a - b);
    if (!slice.length) return 0;
    return slice[Math.floor(slice.length / 2)];
  });
  rows.forEach((r, i) => {
    r.expected = expected[i];
    r.value = r.missing ? 0 : r.points - expected[i];
  });

  const byTeam = {};
  rows.forEach((r) => {
    const t = (byTeam[r.teamId] = byTeam[r.teamId] || {
      teamId: r.teamId, picks: 0, points: 0, expected: 0, started: 0 });
    if (r.missing) { t.unknown = (t.unknown || 0) + 1; return; }
    t.picks++; t.points += r.points; t.expected += r.expected; t.started += r.started;
  });
  const teams = Object.values(byTeam).map((t) => ({
    ...t, value: t.points - t.expected,
    perPick: t.picks ? (t.points - t.expected) / t.picks : 0,
  })).sort((a, b) => b.value - a.value);

  // Letter grade on a curve across the twelve drafts.
  const vals = teams.map((t) => t.value);
  const mu = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mu) * (b - mu), 0) / vals.length) || 1;
  const GRADES = [[1.3, "A+"], [0.85, "A"], [0.5, "A-"], [0.2, "B+"], [-0.2, "B"],
                  [-0.5, "B-"], [-0.85, "C+"], [-1.3, "C"], [-Infinity, "D"]];
  teams.forEach((t) => {
    const z = (t.value - mu) / sd;
    t.z = z;
    t.grade = (GRADES.find(([cut]) => z >= cut) || [0, "D"])[1];
  });

  // A pick whose player can't be identified is not a bust — it is unknown.
  // Letting those sit at 0 points would manufacture fake busts.
  const known = rows.filter((r) => !r.missing);
  const steals = known.slice().sort((a, b) => b.value - a.value).slice(0, 8);
  const busts = known.slice().sort((a, b) => a.value - b.value).slice(0, 8);
  return { season, rows, teams, steals, busts,
    recoveredNames: recovered, unresolvedPicks: unresolved };
}

function renderDraftGrades(data, g) {
  const el = document.getElementById("draft-grades-live");
  if (!el) return;
  if (!g) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Draft analysis loads from ESPN&hellip;</p>";
    return;
  }
  const nameAt = data.managerNameAt;
  const nm = (id) => escHtml(nameAt(id, g.season));

  const teamRows = g.teams.map((t, i) => `<div class="dg-row">
      <span class="dg-rank">${i + 1}</span>
      <span class="dg-grade dg-${t.grade[0]}">${t.grade}</span>
      <span class="dg-mgr">${nm(t.teamId)}</span>
      <span class="dg-n">${t.points.toFixed(0)}</span>
      <span class="dg-n${t.value >= 0 ? " up" : " down"}">${t.value >= 0 ? "+" : ""}${t.value.toFixed(0)}</span>
      <span class="dg-n">${t.started.toFixed(0)}</span>
    </div>`).join("");

  const pickList = (list, cls) => list.map((r) => `<div class="dg-pick ${cls}">
      <span class="dg-pn">${r.round}.${String(((r.pick - 1) % 12) + 1).padStart(2, "0")}</span>
      <span class="dg-pname">${escHtml(r.name)}<i>${r.pos} &middot; ${nm(r.teamId)}</i></span>
      <span class="dg-ppts">${r.points.toFixed(0)}</span>
      <span class="dg-pval${r.value >= 0 ? " up" : " down"}">${r.value >= 0 ? "+" : ""}${r.value.toFixed(0)}</span>
    </div>`).join("");

  el.innerHTML = `<div class="dg-head">192 picks &middot; graded against what each slot
      returned league-wide${freshnessLabel()}</div>
    <div class="dg-list">
      <div class="dg-row head"><span class="dg-rank">#</span><span class="dg-grade">Grade</span>
        <span class="dg-mgr">Manager</span><span class="dg-n">Pts</span>
        <span class="dg-n">vs Expected</span><span class="dg-n">Started</span></div>
      ${teamRows}
    </div>
    <div class="dg-two">
      <div class="dg-col"><div class="dg-col-h">Steals</div>${pickList(g.steals, "steal")}</div>
      <div class="dg-col"><div class="dg-col-h">Busts</div>${pickList(g.busts, "bust")}</div>
    </div>
    ${g.unresolvedPicks ? `<p class="note" style="border-left-color:#B3261E">
      <strong>${g.unresolvedPicks} pick${g.unresolvedPicks === 1 ? "" : "s"}</strong> cannot be
      identified &mdash; those players were dropped before Week 1 and appear on no roster ESPN
      still serves. They keep their slot rather than being removed, and are excluded from the
      steals and busts lists so they don't read as zero-point failures.
      ${g.recoveredNames ? `A further <strong>${g.recoveredNames}</strong> were recovered from
      weekly rosters after the league file came back without names.` : ""}</p>` : ""}
    <p class="note">A pick is measured against the <strong>median return of nearby picks</strong>
    in this league's own draft, so "steal" means beating the going rate for where he was taken
    rather than simply being good. Grades are curved across the twelve drafts.
    <strong>Started</strong> is points this manager actually got in his lineup from his own
    draft picks.</p>`;
}

/* =========================================================================
 * AWARD RACE
 *
 * Six awards, each decided by one stated number so nobody has to argue about
 * what the criteria were. Every race shows the top three and the gap, because
 * "who is winning" is less interesting than "by how much, and who is close".
 * ========================================================================= */
function computeAwards(data, byWeek, mistakes, draft, impact, swap) {
  const live = data.live || {};
  const season = live.season;
  const played = (live.seasonMatchups || []).filter((g) =>
    (g.playoffTierType || "NONE") === "NONE" && g.winner && g.winner !== "UNDECIDED");
  if (!played.length) return null;

  const rec = {};
  played.forEach((g) => {
    [[g.homeTeamId, g.homeScore, g.awayScore], [g.awayTeamId, g.awayScore, g.homeScore]]
      .forEach(([id, pf, pa]) => {
        const r = (rec[id] = rec[id] || { teamId: id, w: 0, l: 0, pf: 0, pa: 0, n: 0, scores: [] });
        r.pf += pf; r.pa += pa; r.n++; r.scores.push(pf);
        if (pf > pa) r.w++; else if (pf < pa) r.l++;
      });
  });
  const teams = Object.values(rec);
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

  const race = (title, blurb, rows, fmt, hiGood) => {
    const sorted = rows.slice().sort((a, b) => hiGood === false ? a.v - b.v : b.v - a.v);
    return { title, blurb, fmt, leader: sorted[0], chasers: sorted.slice(1, 3),
      gap: sorted.length > 1 ? Math.abs(sorted[0].v - sorted[1].v) : 0, all: sorted };
  };

  const awards = [];
  awards.push(race("Most Valuable Manager",
    "Highest points for. The simplest claim on the season.",
    teams.map((t) => ({ teamId: t.teamId, v: t.pf })), (v) => v.toFixed(1)));

  awards.push(race("Best Lineup Setter",
    "Highest share of available points actually started.",
    (mistakes ? mistakes.rows : []).map((r) => ({ teamId: r.teamId, v: r.efficiency })),
    (v) => (v * 100).toFixed(1) + "%"));

  awards.push(race("Best Drafter",
    "Most points above what each draft slot returned league-wide.",
    (draft ? draft.teams : []).map((t) => ({ teamId: t.teamId, v: t.value })),
    (v) => (v >= 0 ? "+" : "") + v.toFixed(0)));

  awards.push(race("Best Trader",
    "Net points started, gained minus given away.",
    (impact ? impact.ledgerRows : []).map((L) => ({ teamId: L.teamId, v: L.net })),
    (v) => (v >= 0 ? "+" : "") + v.toFixed(1)));

  awards.push(race("Most Consistent",
    "Lowest week-to-week scoring deviation.",
    teams.map((t) => {
      const m = mean(t.scores);
      return { teamId: t.teamId,
        v: Math.sqrt(mean(t.scores.map((s) => (s - m) * (s - m)))) };
    }), (v) => v.toFixed(1), false));

  awards.push(race("Luckiest Manager",
    "Wins above what the same scores earn under every other schedule.",
    (swap ? swap.rows : []).map((r) => ({ teamId: r.teamId, v: r.luck })),
    (v) => (v >= 0 ? "+" : "") + v.toFixed(1)));

  return { season, awards: awards.filter((a) => a.leader) };
}

function renderAwards(data, a) {
  const el = document.getElementById("award-race");
  if (!el) return;
  if (!a) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "Award races load from ESPN&hellip;</p>";
    return;
  }
  const nm = (id) => escHtml(data.managerNameAt(id, a.season));
  const cards = a.awards.map((aw) => `<article class="aw-card">
      <div class="aw-title">${aw.title}</div>
      <div class="aw-blurb">${aw.blurb}</div>
      <div class="aw-leader"><span class="aw-crown">&#9733;</span>
        <span class="aw-name">${nm(aw.leader.teamId)}</span>
        <span class="aw-val">${aw.fmt(aw.leader.v)}</span></div>
      ${aw.chasers.map((c, i) => `<div class="aw-chase">
        <span class="aw-pos">${i + 2}</span>
        <span class="aw-name">${nm(c.teamId)}</span>
        <span class="aw-val">${aw.fmt(c.v)}</span></div>`).join("")}
      <div class="aw-gap">Lead: ${aw.fmt(aw.gap).replace("+", "")}</div>
    </article>`).join("");
  el.innerHTML = `<div class="aw-head">Through the completed weeks${freshnessLabel()}</div>
    <div class="aw-grid">${cards}</div>
    <p class="note">Each race is decided by one stated number, shown above the standings for
    it &mdash; no committee, no vibes.</p>`;
}

/* =========================================================================
 * WHAT-IF MACHINE
 *
 * Pick winners for the remaining games and watch the playoff picture move.
 * Games you don't decide are simulated as usual, so the odds shown are always
 * "given what you've forced, how does the rest shake out" rather than a
 * single deterministic finish.
 * ========================================================================= */
/*
 * PLAYOFF_SPOTS is declared in data.js. Script-scoped `const` is visible to
 * later scripts in the same realm, so this resolves in the browser — but it
 * made this file impossible to load on its own, and silently depended on load
 * order. Bind it locally, deferring to data.js when present so the two can
 * never disagree.
 */
const SPOTS = (typeof PLAYOFF_SPOTS !== "undefined") ? PLAYOFF_SPOTS : 6;

const WHATIF = { forced: {} };

function computeWhatIf(data, forced, sims) {
  const live = data.live || {};
  const season = live.season;
  const sched = (live.fullSchedule && live.fullSchedule.length)
    ? live.fullSchedule : (live.seasonMatchups || []);
  const reg = sched.filter((g) => (g.playoffTierType || "NONE") === "NONE");
  const done = reg.filter((g) => g.winner && g.winner !== "UNDECIDED");
  const left = reg.filter((g) => !g.winner || g.winner === "UNDECIDED");
  if (!done.length) return null;

  const teams = [...new Set(done.flatMap((g) => [g.homeTeamId, g.awayTeamId]))];
  const rec = {}, scores = {};
  teams.forEach((t) => { rec[t] = { w: 0, pf: 0 }; scores[t] = []; });
  done.forEach((g) => {
    rec[g.homeTeamId].pf += g.homeScore; rec[g.awayTeamId].pf += g.awayScore;
    scores[g.homeTeamId].push(g.homeScore); scores[g.awayTeamId].push(g.awayScore);
    if (g.homeScore > g.awayScore) rec[g.homeTeamId].w++;
    else if (g.awayScore > g.homeScore) rec[g.awayTeamId].w++;
  });
  const mean = (x) => x.reduce((a, b) => a + b, 0) / x.length;
  const mu = {}, sd = {};
  teams.forEach((t) => {
    mu[t] = mean(scores[t]);
    sd[t] = scores[t].length > 1
      ? Math.sqrt(mean(scores[t].map((s) => (s - mu[t]) * (s - mu[t])))) : 20;
  });

  const N = sims || 8000;
  let seed = 981237;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const gauss = () => {
    const u = rnd() || 1e-9, v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const made = {}; teams.forEach((t) => { made[t] = 0; });
  for (let i = 0; i < N; i++) {
    const w = {}, pf = {};
    teams.forEach((t) => { w[t] = rec[t].w; pf[t] = rec[t].pf; });
    left.forEach((g) => {
      const key = gameKey(g);
      const pick = forced && forced[key];
      let hs = mu[g.homeTeamId] + gauss() * sd[g.homeTeamId];
      let as = mu[g.awayTeamId] + gauss() * sd[g.awayTeamId];
      if (pick === "home" && hs <= as) { const t = hs; hs = as + 0.01; as = t; }
      if (pick === "away" && as <= hs) { const t = as; as = hs + 0.01; hs = t; }
      pf[g.homeTeamId] += hs; pf[g.awayTeamId] += as;
      if (hs >= as) w[g.homeTeamId]++; else w[g.awayTeamId]++;
    });
    teams.slice().sort((x, y) => (w[y] - w[x]) || (pf[y] - pf[x]))
      .forEach((t, idx) => { if (idx < SPOTS) made[t]++; });
  }
  const rows = teams.map((t) => ({ teamId: t, w: rec[t].w, odds: made[t] / N }))
    .sort((a, b) => b.odds - a.odds || b.w - a.w);
  return { season, rows, left, forcedCount: Object.keys(forced || {}).length };
}

function gameKey(g) { return `${g.matchupPeriodId}:${g.homeTeamId}:${g.awayTeamId}`; }

function renderWhatIf(data) {
  const el = document.getElementById("what-if");
  if (!el) return;
  const baseline = computeWhatIf(data, {}, 8000);
  const current = computeWhatIf(data, WHATIF.forced, 8000);
  if (!current) {
    el.innerHTML = '<p class="note" style="border:none;padding-left:0">'
      + "The what-if machine appears once there are games left to decide.</p>";
    return;
  }
  const nm = (id) => escHtml(data.managerNameAt(id, current.season));
  const base = {}; baseline.rows.forEach((r) => { base[r.teamId] = r.odds; });

  const byWeek = {};
  current.left.forEach((g) => { (byWeek[g.matchupPeriodId] = byWeek[g.matchupPeriodId] || []).push(g); });
  const games = Object.keys(byWeek).map(Number).sort((a, b) => a - b).map((wk) => `
    <div class="wi-week"><div class="wi-wk">Week ${wk}</div>
      ${byWeek[wk].map((g) => {
        const k = gameKey(g), pick = WHATIF.forced[k];
        return `<div class="wi-game">
          <button class="wi-pick${pick === "away" ? " on" : ""}" data-wi="${k}" data-side="away">${nm(g.awayTeamId)}</button>
          <span class="wi-at">at</span>
          <button class="wi-pick${pick === "home" ? " on" : ""}" data-wi="${k}" data-side="home">${nm(g.homeTeamId)}</button>
        </div>`;
      }).join("")}
    </div>`).join("");

  const rows = current.rows.map((r, i) => {
    const d = r.odds - (base[r.teamId] ?? r.odds);
    const cls = Math.abs(d) < 0.005 ? "" : d > 0 ? " up" : " down";
    return `<div class="wi-row${i < SPOTS ? "" : " out"}">
      <span class="wi-rank">${i + 1}</span>
      <span class="wi-mgr">${nm(r.teamId)}</span>
      <span class="wi-bar"><span class="wi-fill" style="width:${Math.round(r.odds * 100)}%"></span></span>
      <span class="wi-odds">${(r.odds * 100).toFixed(0)}%</span>
      <span class="wi-delta${cls}">${Math.abs(d) < 0.005 ? "&ndash;"
        : (d > 0 ? "+" : "") + (d * 100).toFixed(0)}</span>
    </div>`;
  }).join("");

  el.innerHTML = `<div class="wi-head">Click a team to force that result &middot;
      ${current.forcedCount} of ${current.left.length} games set${freshnessLabel()}</div>
    <div class="wi-wrap">
      <div class="wi-games">${games}
        <button class="wi-reset" data-wi-reset="1">Clear all</button></div>
      <div class="wi-board">
        <div class="wi-row head"><span class="wi-rank">#</span><span class="wi-mgr">Manager</span>
          <span class="wi-bar"></span><span class="wi-odds">Make</span>
          <span class="wi-delta">&Delta;</span></div>
        ${rows}
      </div>
    </div>
    <p class="note">Forced games are locked to the side you picked; everything else is still
    simulated, so the odds stay honest rather than collapsing to one scripted finish.
    <strong>&Delta;</strong> is the change against the untouched forecast.</p>`;
}

// One delegated handler for the whole machine.
document.addEventListener("click", function (e) {
  const reset = e.target.closest && e.target.closest("[data-wi-reset]");
  if (reset) { WHATIF.forced = {}; renderWhatIf(window.B12Live); return; }
  const btn = e.target.closest && e.target.closest("[data-wi]");
  if (!btn) return;
  const k = btn.dataset.wi, side = btn.dataset.side;
  WHATIF.forced[k] = WHATIF.forced[k] === side ? undefined : side;
  if (!WHATIF.forced[k]) delete WHATIF.forced[k];
  renderWhatIf(window.B12Live);
});

/* =========================================================================
 * MANAGER PROFILES
 *
 * One manager at a time: season line, head-to-head against each opponent,
 * their draft class, every trade they made, and how well they set lineups.
 * Everything already computed above, re-sliced per person.
 * ========================================================================= */
const PROFILE = { current: null };

function renderManagerProfiles(data, ctx) {
  const el = document.getElementById("manager-profiles");
  if (!el) return;
  const season = (data.live || {}).season;
  const ids = Object.keys(TEAM_MANAGER_MAP).map(Number).sort((a, b) =>
    data.managerNameAt(a, season).localeCompare(data.managerNameAt(b, season)));
  if (PROFILE.current == null) PROFILE.current = ids[0];
  const id = PROFILE.current;
  const nm = (x) => escHtml(data.managerNameAt(x, season));

  const tabs = ids.map((t) => `<button class="mp-tab${t === id ? " on" : ""}"
      data-mp="${t}">${nm(t)}</button>`).join("");

  const table = ctx.seasonTable && ctx.seasonTable.rows.find((r) => r.teamId === id);
  const mist = ctx.mistakes && ctx.mistakes.rows.find((r) => r.teamId === id);
  const dg = ctx.draft && ctx.draft.teams.find((t) => t.teamId === id);
  const led = ctx.impact && ctx.impact.ledgerRows.find((L) => L.teamId === id);
  const pp = ctx.playoff && ctx.playoff.rows.find((r) => r.teamId === id);
  const sw = ctx.swap && ctx.swap.rows.find((r) => r.teamId === id);

  const stat = (k, v, sub) => `<div class="mp-stat"><span>${k}</span><b>${v}</b>${
    sub ? `<i>${sub}</i>` : ""}</div>`;

  /*
   * All-time head-to-head, not just this season. Current managers first in
   * descending win order, then anyone who has since left the league — those
   * games happened and dropping them would understate the record.
   */
  const mine = (ctx.h2h && ctx.h2h[id]) || {};
  const active = Object.keys(mine).filter((k) => !k.startsWith("slug:"))
    .map((k) => ({ key: k, label: nm(Number(k)), rec: mine[k], gone: false }))
    .filter((x) => Number(x.key) !== id);
  const departed = Object.keys(mine).filter((k) => k.startsWith("slug:"))
    .map((k) => ({ key: k, rec: mine[k], gone: true,
      label: (ctx.h2hNames && ctx.h2hNames[k.slice(5)]) || k.slice(5) }));
  const order = (x, y) => (y.rec.w - y.rec.l) - (x.rec.w - x.rec.l)
    || (y.rec.w + y.rec.l) - (x.rec.w + x.rec.l);
  active.sort(order); departed.sort(order);
  const line = (x) => {
    const n = x.rec.w + x.rec.l;
    const cls = x.rec.w > x.rec.l ? " up" : x.rec.w < x.rec.l ? " down" : "";
    return `<div class="mp-h2h${x.gone ? " gone" : ""}">
      <span>${escHtml(x.label)}${x.gone ? "<i>inactive</i>" : ""}</span>
      <b class="${cls.trim()}">${x.rec.w}&ndash;${x.rec.l}</b></div>`;
  };
  const tot = [...active, ...departed].reduce((a, x) =>
    ({ w: a.w + x.rec.w, l: a.l + x.rec.l }), { w: 0, l: 0 });
  const h2hRow = (active.map(line).join("") + departed.map(line).join(""))
    || '<div class="mp-empty">No completed games on file.</div>';

  // Every pick a manager made, in order — including ones whose player can no
  // longer be identified. Omitting those renumbered the draft and hid four of
  // Aidan Goss's sixteen picks.
  const myPicks = ctx.draft
    ? ctx.draft.rows.filter((r) => r.teamId === id).map((r) => `
        <div class="mp-pick${r.missing ? " unknown" : ""}">
        <span class="mp-pk">${r.round}.${String(((r.pick - 1) % 12) + 1).padStart(2, "0")}</span>
        <span class="mp-pn">${escHtml(r.name)}<i>${r.pos}</i></span>
        <span class="mp-pv${r.missing ? "" : r.value >= 0 ? " up" : " down"}">${
          r.missing ? "&mdash;" : (r.value >= 0 ? "+" : "") + r.value.toFixed(0)}</span></div>`).join("")
    : "";

  const myTrades = ctx.impact
    ? ctx.impact.trades.filter((t) => t.aId === id || t.bId === id).map((t) => {
        const mine = t.aId === id ? t.aGot : t.bGot;
        const theirs = t.aId === id ? t.bGot : t.aGot;
        const other = t.aId === id ? t.b : t.a;
        const net = t.aId === id ? t.net : -t.net;
        return `<div class="mp-trade">
          <div class="mp-tt">vs ${escHtml(other)}${t.week ? ` &middot; wk ${t.week}` : ""}
            <span class="mp-tnet${net >= 0 ? " up" : " down"}">${net >= 0 ? "+" : ""}${net.toFixed(1)}</span></div>
          <div class="mp-tb"><b>Got</b> ${mine.map((p) => escHtml(p.name)).join(", ") || "&mdash;"}</div>
          <div class="mp-tb"><b>Gave</b> ${theirs.map((p) => escHtml(p.name)).join(", ") || "&mdash;"}</div>
        </div>`;
      }).join("")
    : "";

  el.innerHTML = `<div class="mp-tabs">${tabs}</div>
    <div class="mp-body">
      <div class="mp-name">${nm(id)}<span>${escHtml((TEAM_MANAGER_MAP[id] || {}).team || "")}</span></div>
      <div class="mp-stats">
        ${table ? stat("Record", `${table.w}&ndash;${table.l}`, `${table.pf.toFixed(0)} PF`) : ""}
        ${table ? stat("All-Play", `${table.apW}&ndash;${table.apL}`,
            `${(table.apPct * 100).toFixed(0)}%`) : ""}
        ${pp ? stat("Playoff Odds", `${(pp.odds * 100).toFixed(0)}%`,
            `seed ${pp.avgSeed.toFixed(1)} avg`) : ""}
        ${mist ? stat("Lineup Efficiency", `${(mist.efficiency * 100).toFixed(1)}%`,
            `${mist.winsLost} win${mist.winsLost === 1 ? "" : "s"} lost`) : ""}
        ${dg ? stat("Draft Grade", dg.grade, `${dg.value >= 0 ? "+" : ""}${dg.value.toFixed(0)} vs slot`) : ""}
        ${led ? stat("Trade Net", `${led.net >= 0 ? "+" : ""}${led.net.toFixed(0)}`,
            `${led.trades} trade${led.trades === 1 ? "" : "s"}`) : ""}
        ${sw ? stat("Schedule Luck", `${sw.luck >= 0 ? "+" : ""}${sw.luck.toFixed(1)}`,
            `vs ${sw.avgWins.toFixed(1)} avg wins`) : ""}
      </div>
      <div class="mp-cols">
        <div class="mp-col"><div class="mp-col-h">Head to Head
          <i>${ctx.h2hMeta && ctx.h2hMeta.complete
              ? `all-time &middot; ${ctx.h2hMeta.seasons[0]}&ndash;${ctx.h2hMeta.seasons[ctx.h2hMeta.seasons.length - 1]} &middot; ${tot.w}&ndash;${tot.l}`
              : "current season only"}</i></div><div class="mp-h2hs">${h2hRow}</div></div>
        <div class="mp-col"><div class="mp-col-h">Draft Class</div><div class="mp-picks">${myPicks || '<div class="mp-empty">No picks on file.</div>'}</div></div>
        <div class="mp-col"><div class="mp-col-h">Trades</div><div class="mp-trades">${myTrades || '<div class="mp-empty">No trades this season.</div>'}</div></div>
      </div>
    </div>`;
}

document.addEventListener("click", function (e) {
  const t = e.target.closest && e.target.closest("[data-mp]");
  if (!t) return;
  PROFILE.current = Number(t.dataset.mp);
  if (window.__ANALYSIS_CTX) renderManagerProfiles(window.B12Live, window.__ANALYSIS_CTX);
});

/* =========================================================================
 * COMPLETE HEAD-TO-HEAD, for the manager profiles
 *
 * The first version of this counted only the current season's regular-season
 * games, which is wrong for a league that has been running since 2023 — most
 * of these managers have four years of history against each other, and the
 * profile was quietly throwing it away.
 *
 * index.html already assembles the authoritative record in ALL_H2H: 2023 from
 * the league's own transcript, 2024-25 from ESPN's history file, the current
 * season live, plus real playoff games and Hawkins Cup results, with
 * consolation-ladder games excluded. That is the record the Head-to-Head page
 * shows, so the profiles must read the same array or the two will disagree.
 *
 * The join is fiddly for one reason: ALL_H2H keys managers by slug ("hawkins")
 * while everything in this file keys by ESPN teamId. MGRS maps slug -> full
 * name and TEAM_MANAGER_MAP maps teamId -> full name, so names are the bridge.
 * Departed managers have no teamId at all, so they are carried by slug and
 * surfaced separately — Hawkins really did play Dillon Jacobs in 2024, and
 * dropping those games would misstate his record.
 * ========================================================================= */
function buildCompleteH2H(data) {
  const season = (data.live || {}).season;
  const empty = { byTeam: {}, names: {}, meta: { complete: false, seasons: [], games: 0 } };
  const rows = (typeof ALL_H2H !== "undefined" && ALL_H2H.length) ? ALL_H2H : null;
  if (!rows || typeof MGRS === "undefined") {
    // Fall back to the current season so the panel still renders something
    // truthful, clearly labelled as partial.
    const byTeam = {};
    (data.live.seasonMatchups || []).filter((g) =>
      (g.playoffTierType || "NONE") === "NONE" && g.winner && g.winner !== "UNDECIDED")
      .forEach((g) => {
        const [a, b] = [g.homeTeamId, g.awayTeamId];
        ((byTeam[a] = byTeam[a] || {})[b] = byTeam[a][b] || { w: 0, l: 0 });
        ((byTeam[b] = byTeam[b] || {})[a] = byTeam[b][a] || { w: 0, l: 0 });
        if (g.homeScore === g.awayScore) return;
        if (g.homeScore > g.awayScore) { byTeam[a][b].w++; byTeam[b][a].l++; }
        else { byTeam[b][a].w++; byTeam[a][b].l++; }
      });
    return { byTeam, names: {}, meta: { complete: false, seasons: [season], games: 0 } };
  }

  // slug <-> teamId, bridged by full name.
  const slugByName = {}; MGRS.forEach((m) => { slugByName[m.name] = m.id; });
  const nameBySlug = {}; MGRS.forEach((m) => { nameBySlug[m.id] = m.name; });
  const teamBySlug = {}, slugByTeam = {};
  Object.keys(TEAM_MANAGER_MAP).forEach((tid) => {
    const slug = slugByName[TEAM_MANAGER_MAP[tid].manager];
    if (slug) { teamBySlug[slug] = Number(tid); slugByTeam[tid] = slug; }
  });

  const bySlug = {};
  const seasons = new Set();
  let counted = 0;
  rows.forEach((r) => {
    const a = r[1], sa = r[2], b = r[3], sb = r[4];
    if (sa === sb) return;                      // a tie moves neither record
    seasons.add(r[6]);
    counted++;
    const w = sa > sb ? a : b, l = sa > sb ? b : a;
    ((bySlug[w] = bySlug[w] || {})[l] = bySlug[w][l] || { w: 0, l: 0 }).w++;
    ((bySlug[l] = bySlug[l] || {})[w] = bySlug[l][w] || { w: 0, l: 0 }).l++;
  });

  // Re-key to teamIds where a current manager exists; keep slugs for the rest
  // so a profile can still show "vs Dillon Jacobs (inactive)".
  const byTeam = {};
  Object.keys(slugByTeam).forEach((tid) => {
    const mySlug = slugByTeam[tid];
    const mine = bySlug[mySlug] || {};
    const out = {};
    Object.keys(mine).forEach((oppSlug) => {
      const oppTeam = teamBySlug[oppSlug];
      out[oppTeam != null ? oppTeam : `slug:${oppSlug}`] = mine[oppSlug];
    });
    byTeam[tid] = out;
  });

  return { byTeam, names: nameBySlug,
    meta: { complete: true, seasons: [...seasons].sort(), games: counted } };
}

/* ----------------------------------------------------------- bootstrap --- */
async function runAnalysis(data) {
  if (!data || !data.live) return;
  const byWeek = await ensureWeeklyData(data);
  const mistakes = computeLineupMistakes(data, byWeek);
  /*
   * Grade once to find which picks still have no name, resolve just those
   * against ESPN's athlete endpoint, then grade again with the full set.
   * Two passes rather than one so the lookup only ever fires for the handful
   * that actually need it.
   */
  let draft = computeDraftGrades(data, byWeek);
  if (draft && draft.unresolvedPicks) {
    const missingIds = draft.rows.filter((r) => r.missing).map((r) => r.playerId);
    const extra = await resolvePlayerNames(missingIds);
    if (Object.keys(extra).length) draft = computeDraftGrades(data, byWeek, extra);
  }
  let trades = null;
  try { trades = await fetch("trades_2026.json", { cache: "no-store" }).then((r) => r.json()); }
  catch (e) { console.warn("trades_2026.json not available:", e.message); }
  const impact = computeTradeImpact(data, byWeek, trades);
  const swap = typeof computeScheduleSwap === "function" ? computeScheduleSwap(data) : null;
  const seasonTable = typeof computeSeasonTable === "function" ? computeSeasonTable(data) : null;
  const playoff = typeof computePlayoffPath === "function" ? computePlayoffPath(data) : null;

  const h2h = buildCompleteH2H(data);

  const ctx = { mistakes, draft, impact, swap, seasonTable, playoff,
    h2h: h2h.byTeam, h2hMeta: h2h.meta, h2hNames: h2h.names };
  window.__ANALYSIS_CTX = ctx;

  try { renderLineupMistakes(data, byWeek); } catch (e) { console.error(e); }
  try { renderTrades(data, impact); } catch (e) { console.error(e); }
  try { renderDraftGrades(data, draft); } catch (e) { console.error(e); }
  try { renderAwards(data, computeAwards(data, byWeek, mistakes, draft, impact, swap)); } catch (e) { console.error(e); }
  try { renderWhatIf(data); } catch (e) { console.error(e); }
  try { renderManagerProfiles(data, ctx); } catch (e) { console.error(e); }
}

document.addEventListener("b12live:ready", (e) => { runAnalysis(e.detail); });

if (typeof module !== "undefined" && module.exports) {
  module.exports = { optimalLineup, computeLineupMistakes, computeTradeImpact, buildCompleteH2H,
    computeDraftGrades, computeAwards, computeWhatIf, gameKey, LINEUP, STARTER_COUNT };
}
