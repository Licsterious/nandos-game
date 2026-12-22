'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open, bestPerTeam } = require('../db');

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

  // Leaderboard: only finished competitive games, lowest average first, no personal details
  const better = await s.createGroup(friend, outlet, 'Better', 'ORDER3');
  await s.createGroup(friend, outlet, 'Never played', 'ORDER4');
  await s.startCompetitive(better);
  await s.saveScores(better, [{ playerId: friend, rank: 1, total: 1, perfects: 1 }], 1);
  assert.deepEqual(bestPerTeam(await s.leaderboard()), [
    { id: better, name: 'Better', outletId: outlet, outlet: 'Test outlet', score: 1 },
    { id: group, name: 'Friday crew', outletId: outlet, outlet: 'Test outlet', score: 3.35 },
  ]);

  // Admin overview
  const o = await s.adminOverview();
  assert.equal(o.players.length, 2);
  assert.equal(o.groups.find((g) => g.group_id === group).scores.length, 2);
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

test('leaderboard shows a returning group once, with its best score', async () => {
  const s = await open(':memory:');
  const a = await s.addOutlet('A');
  const b = await s.addOutlet('B');
  const host = await s.savePlayer('+6591234567', 'Darren');
  const other = await s.savePlayer('+6598765432', 'Priya');
  let order = 0;
  const play = async (player, outlet, name, score) => {
    const id = await s.createGroup(player, outlet, name, 'ORDER' + ++order);
    await s.startCompetitive(id);
    await s.saveScores(id, [{ playerId: player, rank: 1, total: score, perfects: 0 }], score);
    return id;
  };
  const board = async (outlet) => bestPerTeam((await s.leaderboard()).filter((g) => !outlet || g.outletId === outlet))
    .map((g) => [g.id, g.name, g.score]);

  const pals = await play(host, a, 'Peri Pals', 2.4);
  const rival = await play(other, a, 'Rivals', 2);
  assert.deepEqual(await board(), [[rival, 'Rivals', 2], [pals, 'Peri Pals', 2.4]]);

  await play(host, b, 'peri pals', 5); // worse: nothing moves, but it is their best at outlet B
  assert.deepEqual(await board(), [[rival, 'Rivals', 2], [pals, 'Peri Pals', 2.4]]);
  assert.deepEqual(await board(b), [[pals, 'peri pals', 5]]);

  await play(host, a, 'Peri Pals', 1.1); // better: climbs, same id
  assert.deepEqual(await board(), [[pals, 'Peri Pals', 1.1], [rival, 'Rivals', 2]]);

  const same = await play(other, a, 'Peri Pals', 3); // same name, different host: a different group
  assert.deepEqual(await board(), [[pals, 'Peri Pals', 1.1], [rival, 'Rivals', 2], [same, 'Peri Pals', 3]]);
  assert.ok(bestPerTeam(await s.leaderboard()).every((g) => !('team' in g)));
  assert.equal((await s.adminOverview()).groups.length, 5, 'every game is still saved');

  // Renaming one visit renames that group's other visits too, and nobody else's
  assert.equal((await s.renameGroup(pals, 'Nice Name')).length, 3);
  assert.deepEqual(await board(), [[pals, 'Nice Name', 1.1], [rival, 'Rivals', 2], [same, 'Peri Pals', 3]]);
  assert.deepEqual(await s.renameGroup(999, 'Nobody'), []);
  assert.equal(await s.renamePlayer(host, 'Dee'), true);
  assert.equal((await s.adminOverview()).players.find((p) => p.player_id === host).name, 'Dee');
  assert.equal(await s.renamePlayer(999, 'Nobody'), false);
  s.close();
});
