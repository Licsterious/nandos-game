'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../db');

test('players, outlets, groups, competitive scores and outlet deletion', async () => {
  const s = await open(':memory:');
  const one = async (sql, args = []) => {
    const rs = await s.client.execute({ sql, args });
    return rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, r[i]])));
  };

  const outlet = await s.addOutlet('Test outlet');
  assert.equal(outlet, 1);
  assert.equal((await s.getOutlet(outlet)).name, 'Test outlet');
  assert.equal(await s.getOutlet(99), null);

  const host = await s.savePlayer('+6591234567', 'Darren');
  const friend = await s.savePlayer('+6598765432', 'Priya');
  assert.equal(host, 1);
  assert.equal(friend, 2);

  // Same phone again = same player_id, name updated
  assert.equal(await s.savePlayer('+6591234567', 'Daz'), host);
  assert.equal((await one('SELECT name FROM players WHERE player_id = ?', [host]))[0].name, 'Daz');

  // Groups: host + outlet + name, one per order
  const group = await s.createGroup(host, outlet, 'Friday crew', 'ORDER1');
  const [row] = await one('SELECT * FROM game_groups WHERE group_id = ?', [group]);
  assert.equal(row.host_player_id, host);
  assert.equal(row.outlet_id, outlet);
  assert.equal(row.name, 'Friday crew');
  assert.equal(await s.orderHasGroup('ORDER1'), true);
  assert.equal(await s.orderHasGroup('ORDER2'), false);
  assert.equal(await s.createGroup(friend, outlet, 'Again', 'ORDER1'), null, 'second group for the same order is refused');

  // Competitive: one per group, scores + group average saved
  assert.equal(await s.hasPlayedCompetitive(group), false);
  assert.equal(await s.startCompetitive(group), true);
  assert.equal(await s.startCompetitive(group), false, 'second competitive game is refused');
  assert.equal(await s.hasPlayedCompetitive(group), true);
  await s.saveScores(group, [
    { playerId: host, rank: 1, total: 0.5, perfects: 2 },
    { playerId: friend, rank: 2, total: 6.2, perfects: 1 },
  ], 3.35);
  assert.equal((await one('SELECT competitive_avg_score FROM game_groups WHERE group_id = ?', [group]))[0].competitive_avg_score, 3.35);
  assert.deepEqual(await one('SELECT player_id, rank, total_score, perfects FROM competitive_scores WHERE group_id = ? ORDER BY rank', [group]), [
    { player_id: host, rank: 1, total_score: 0.5, perfects: 2 },
    { player_id: friend, rank: 2, total_score: 6.2, perfects: 1 },
  ]);

  // Admin overview
  const o = await s.adminOverview();
  assert.equal(o.players.length, 2);
  assert.equal(o.groups[0].scores.length, 2);
  assert.equal(o.players.find((p) => p.player_id === host).wins, 1);

  // Renaming and deleting outlets: unused ones go for good, used ones are hidden but kept for history
  assert.equal(await s.renameOutlet(outlet, 'Test outlet'), true);
  const unused = await s.addOutlet('Unused');
  assert.equal(await s.deleteOutlet(unused), 'removed');
  assert.equal((await one('SELECT COUNT(*) AS n FROM outlets WHERE outlet_id = ?', [unused]))[0].n, 0);
  assert.equal(await s.deleteOutlet(outlet), 'hidden');
  assert.equal(await s.getOutlet(outlet), null, 'hidden outlet cannot be picked for new games');
  assert.ok(!(await s.listOutlets()).some((x) => x.id === outlet));
  assert.equal((await s.adminOverview()).groups.find((g) => g.group_id === group).outlet_name, 'Test outlet');
  assert.equal(await s.deleteOutlet(outlet), null, 'deleting twice does nothing');

  s.close();
});
