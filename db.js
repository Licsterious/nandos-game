'use strict';
// Database for players, groups, outlets and competitive scores.
//
// Uses Turso (hosted SQLite) when TURSO_DATABASE_URL is set, e.g. on Render.
// Otherwise uses a local SQLite file (db/cookdachic.db) so you can develop offline.
// Same SQL either way, through the @libsql/client package.

const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');

const LOCAL_FILE = process.env.DB_FILE || path.join(__dirname, 'db', 'cookdachic.db');
const REMOTE_URL = process.env.TURSO_DATABASE_URL || '';

/** Where the data lives, for the startup log (never prints the token). */
const describe = () => (REMOTE_URL ? `Turso (${REMOTE_URL.replace(/\?.*$/, '')})` : `local file ${LOCAL_FILE}`);

function connect(target) {
  if (target === ':memory:') return createClient({ url: ':memory:' });
  if (REMOTE_URL && !target) return createClient({ url: REMOTE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  const file = target || LOCAL_FILE;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return createClient({ url: 'file:' + file.replace(/\\/g, '/') });
}

// Result set -> plain objects keyed by column name.
const rowsOf = (rs) => rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, r[i]])));
const firstOf = (rs) => rowsOf(rs)[0] || null;
const isUniqueError = (e, col) => new RegExp(`UNIQUE constraint failed: ${col.replace('.', '\\.')}`).test(String(e && e.message));

// Group names that count as the same: capitals and extra spaces don't matter.
const sameName = (name) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Keeps one leaderboard entry per returning group: its best score.
 * @param {object[]} entries from leaderboard(), best first, so the first one seen for a team is its best
 */
function bestPerTeam(entries) {
  const seen = new Set();
  return entries.filter((e) => !seen.has(e.team) && seen.add(e.team)).map(({ team, groupId, playedAt, ...shown }) => shown);
}

async function migrate(c) {
  await c.executeMultiple(fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8'));
  // Older databases: add columns that were introduced after the table was first created.
  const colsOf = async (t) => rowsOf(await c.execute(`PRAGMA table_info(${t})`)).map((r) => r.name);
  const groupCols = await colsOf('game_groups');
  const add = async (cols, table, col, def) => { if (!cols.includes(col)) await c.execute(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
  await add(groupCols, 'game_groups', 'competitive_played', 'INTEGER NOT NULL DEFAULT 0');
  await add(groupCols, 'game_groups', 'competitive_played_at', 'TEXT');
  await add(groupCols, 'game_groups', 'name', 'TEXT');
  await add(groupCols, 'game_groups', 'order_id', 'TEXT');
  if (!groupCols.includes('competitive_avg_score')) {
    await c.execute('ALTER TABLE game_groups ADD COLUMN competitive_avg_score REAL');
    // Fill in averages for competitive games saved before this column existed.
    await c.execute(`UPDATE game_groups SET competitive_avg_score =
      (SELECT ROUND(AVG(total_score), 2) FROM competitive_scores s WHERE s.group_id = game_groups.group_id)
      WHERE EXISTS (SELECT 1 FROM competitive_scores s WHERE s.group_id = game_groups.group_id)`);
  }
  await add(await colsOf('outlets'), 'outlets', 'deleted_at', 'TEXT');
  // One group per order. Older groups made before this rule have no order_id and are ignored.
  await c.execute('CREATE UNIQUE INDEX IF NOT EXISTS game_groups_one_per_order ON game_groups(order_id) WHERE order_id IS NOT NULL');
}

/**
 * Connect and make sure the tables exist. Every method returns a Promise.
 * @param {string} [target] ':memory:' or a file path (tests); omit for the normal database.
 */
async function open(target) {
  const c = connect(target);
  await migrate(c);
  const run = (sql, args = []) => c.execute({ sql, args });

  const api = {
    client: c,

    // Same phone number = same player. Their latest name is kept.
    async savePlayer(phone, name) {
      const found = firstOf(await run('SELECT player_id FROM players WHERE phone = ?', [phone]));
      if (found) {
        await run('UPDATE players SET name = ? WHERE player_id = ?', [name, found.player_id]);
        return found.player_id;
      }
      try {
        return firstOf(await run('INSERT INTO players (phone, name) VALUES (?, ?) RETURNING player_id', [phone, name])).player_id;
      } catch (e) {
        if (!isUniqueError(e, 'players.phone')) throw e;
        return api.savePlayer(phone, name); // same phone registered at the same moment: use that row
      }
    },

    renamePlayer: async (id, name) => (await run('UPDATE players SET name = ? WHERE player_id = ?', [name, id])).rowsAffected === 1,

    // Renames the group and the same group's other visits (same host, same name), so the leaderboard
    // still sees them as one. Returns the ids renamed; empty if there's no such group.
    async renameGroup(id, name) {
      const all = rowsOf(await run(
        'SELECT group_id, name FROM game_groups WHERE host_player_id = (SELECT host_player_id FROM game_groups WHERE group_id = ?)', [id]));
      const old = all.find((g) => g.group_id === id);
      if (!old) return [];
      const ids = old.name ? all.filter((g) => g.name && sameName(g.name) === sameName(old.name)).map((g) => g.group_id) : [id];
      await run(`UPDATE game_groups SET name = ? WHERE group_id IN (${ids.map(() => '?').join(',')})`, [name, ...ids]);
      return ids;
    },

    // Deleted outlets can't be picked for new games.
    getOutlet: async (id) => firstOf(await run('SELECT outlet_id, name FROM outlets WHERE outlet_id = ? AND deleted_at IS NULL', [id])),
    listOutlets: async () => rowsOf(await run('SELECT outlet_id, name FROM outlets WHERE deleted_at IS NULL ORDER BY name'))
      .map((o) => ({ id: o.outlet_id, name: o.name })),
    addOutlet: async (name) => firstOf(await run('INSERT INTO outlets (name) VALUES (?) RETURNING outlet_id', [name])).outlet_id,
    renameOutlet: async (id, name) =>
      (await run('UPDATE outlets SET name = ? WHERE outlet_id = ? AND deleted_at IS NULL', [name, id])).rowsAffected === 1,

    // No past games: removed for good ('removed'). Has games: hidden but kept so their history
    // still shows the outlet name ('hidden'). null if there's no such (active) outlet.
    // Both statements run atomically; only one of them can match.
    async deleteOutlet(id) {
      const used = 'EXISTS (SELECT 1 FROM game_groups g WHERE g.outlet_id = outlets.outlet_id)';
      const [hide, remove] = await c.batch([
        { sql: `UPDATE outlets SET deleted_at = datetime('now') WHERE outlet_id = ? AND deleted_at IS NULL AND ${used}`, args: [id] },
        { sql: `DELETE FROM outlets WHERE outlet_id = ? AND deleted_at IS NULL AND NOT ${used}`, args: [id] },
      ], 'write');
      return hide.rowsAffected ? 'hidden' : remove.rowsAffected ? 'removed' : null;
    },

    // Returns null if this order already has a group (enforced by a unique index, so it holds under races too).
    async createGroup(hostPlayerId, outletId, name, orderId) {
      try {
        return firstOf(await run(
          'INSERT INTO game_groups (host_player_id, outlet_id, name, order_id) VALUES (?, ?, ?, ?) RETURNING group_id',
          [hostPlayerId, outletId ?? null, name ?? null, orderId ?? null])).group_id;
      } catch (e) {
        if (isUniqueError(e, 'game_groups.order_id')) return null;
        throw e;
      }
    },
    orderHasGroup: async (orderId) => !!firstOf(await run('SELECT group_id FROM game_groups WHERE order_id = ?', [orderId])),
    hasPlayedCompetitive: async (groupId) =>
      !!firstOf(await run('SELECT competitive_played FROM game_groups WHERE group_id = ?', [groupId]))?.competitive_played,

    // Only flips 0 -> 1, so two starts at once can't both succeed. False if already used.
    startCompetitive: async (groupId) => (await run(
      `UPDATE game_groups SET competitive_played = 1, competitive_played_at = datetime('now')
       WHERE group_id = ? AND competitive_played = 0`, [groupId])).rowsAffected === 1,

    // Saves each player's result plus the group's average total, all or nothing.
    async saveScores(groupId, rows, avg) {
      await c.batch([
        ...rows.map((r) => ({
          sql: `INSERT OR REPLACE INTO competitive_scores (group_id, player_id, rank, total_score, perfects) VALUES (?, ?, ?, ?, ?)`,
          args: [groupId, r.playerId, r.rank, r.total, r.perfects],
        })),
        { sql: 'UPDATE game_groups SET competitive_avg_score = ? WHERE group_id = ?', args: [avg, groupId] },
      ], 'write');
    },

    // Public leaderboard: every finished competitive game, best (lowest) average first.
    // Ties go to whoever played first. No player names or phone numbers.
    // Each order makes a new group, so games by the same host (= same phone) under the same group name
    // share a `team`, and the id of their first game. Pass the list through bestPerTeam() to show each once.
    async leaderboard() {
      const rows = rowsOf(await run(
        `SELECT g.group_id, g.host_player_id, g.name, g.outlet_id, o.name AS outlet_name, g.competitive_avg_score AS score, g.competitive_played_at
       FROM game_groups g LEFT JOIN outlets o ON o.outlet_id = g.outlet_id
       WHERE g.competitive_avg_score IS NOT NULL
       ORDER BY g.competitive_avg_score, g.competitive_played_at, g.group_id`));
      const teamOf = (g) => (g.name ? `${g.host_player_id}:${sameName(g.name)}` : `#${g.group_id}`);
      const firstId = new Map();
      for (const g of rows) firstId.set(teamOf(g), Math.min(g.group_id, firstId.get(teamOf(g)) ?? Infinity));
      return rows.map((g) => ({
        id: firstId.get(teamOf(g)), groupId: g.group_id, team: teamOf(g), name: g.name || 'Group', outletId: g.outlet_id, outlet: g.outlet_name, score: g.score,
        playedAt: g.competitive_played_at, // UTC, "YYYY-MM-DD HH:MM:SS"
      }));
    },

    // Everything the admin page shows, in one go.
    async adminOverview() {
      const [players, groups, scores, outlets] = await c.batch([
        `SELECT p.player_id, p.name, p.phone, p.created_at,
           (SELECT COUNT(*) FROM game_groups g WHERE g.host_player_id = p.player_id) AS groups_hosted,
           COUNT(s.group_id)   AS competitive_games,
           MIN(s.total_score)  AS best_score,
           SUM(s.rank = 1)     AS wins,
           SUM(s.perfects = 3) AS perfect_games
         FROM players p LEFT JOIN competitive_scores s ON s.player_id = p.player_id
         GROUP BY p.player_id ORDER BY p.player_id DESC`,
        `SELECT g.group_id, g.name, g.created_at, g.competitive_played, g.competitive_played_at, g.competitive_avg_score,
           g.host_player_id, h.name AS host_name, h.phone AS host_phone,
           g.outlet_id, o.name AS outlet_name
         FROM game_groups g
         JOIN players h ON h.player_id = g.host_player_id
         LEFT JOIN outlets o ON o.outlet_id = g.outlet_id
         ORDER BY g.group_id DESC`,
        `SELECT s.group_id, s.player_id, p.name, s.rank, s.total_score, s.perfects
         FROM competitive_scores s JOIN players p ON p.player_id = s.player_id
         ORDER BY s.group_id, s.rank`,
        `SELECT o.outlet_id, o.name, o.created_at, o.deleted_at,
           COUNT(g.group_id) AS groups,
           COALESCE(SUM(g.competitive_played), 0) AS competitive_games
         FROM outlets o LEFT JOIN game_groups g ON g.outlet_id = o.outlet_id
         GROUP BY o.outlet_id ORDER BY o.outlet_id`,
      ], 'read');
      const byGroup = new Map();
      for (const s of rowsOf(scores)) {
        if (!byGroup.has(s.group_id)) byGroup.set(s.group_id, []);
        byGroup.get(s.group_id).push({ playerId: s.player_id, name: s.name, rank: s.rank, total: s.total_score, perfects: s.perfects });
      }
      return {
        players: rowsOf(players),
        groups: rowsOf(groups).map((g) => ({ ...g, scores: byGroup.get(g.group_id) || [] })),
        outlets: rowsOf(outlets),
      };
    },

    close: () => c.close(),
  };
  return api;
}

module.exports = { open, describe, bestPerTeam };
