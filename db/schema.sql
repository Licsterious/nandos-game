-- Nandos Game database schema (SQLite)
-- IDs are assigned automatically: 1, 2, 3, ...

PRAGMA foreign_keys = ON;

-- Restaurants the game runs in
CREATE TABLE IF NOT EXISTS outlets (
  outlet_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  deleted_at  TEXT    -- set when an admin deletes an outlet that has past games (kept for history)
);

-- One row per person, identified by the phone number they enter
CREATE TABLE IF NOT EXISTS players (
  player_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  phone       TEXT    NOT NULL UNIQUE,
  name        TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- One row per table game. The host is the player who started it.
-- ("groups" is an SQL keyword, so the table is called game_groups.)
CREATE TABLE IF NOT EXISTS game_groups (
  group_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT,              -- chosen by the host, e.g. "Friday crew"
  order_id        TEXT,              -- the order that started this group; one group per order
  host_player_id  INTEGER NOT NULL REFERENCES players(player_id),
  outlet_id       INTEGER REFERENCES outlets(outlet_id),
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  competitive_played     INTEGER NOT NULL DEFAULT 0,  -- 1 once the group has started its one competitive game
  competitive_played_at  TEXT,
  competitive_avg_score  REAL      -- average of every player's total in the competitive game (lower is better)
);

-- Each player's result from their group's competitive game
CREATE TABLE IF NOT EXISTS competitive_scores (
  group_id     INTEGER NOT NULL REFERENCES game_groups(group_id),
  player_id    INTEGER NOT NULL REFERENCES players(player_id),
  rank         INTEGER NOT NULL,
  total_score  REAL    NOT NULL,   -- golf score, lower is better
  perfects     INTEGER NOT NULL,   -- rounds cooked Perfect (out of 3)
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_id, player_id)
);
