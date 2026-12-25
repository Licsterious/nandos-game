# Nandos Game

A multiplayer browser game for a group after ordering (prototype / showcase). The host fills in their name, phone, group name and outlet, friends scan the QR code to join, and everyone tries to take the chicken off the grill at the secret perfect moment. 3 rounds, golf scoring (lowest wins).

## Run it on your computer

```powershell
npm install
npm start
```

- Host: `http://localhost:3000/?order=A1234` (each order ID can start one group, so change it to test again)
- Phones on the same Wi-Fi join through the QR code in the lobby.
- Admin: `http://localhost:3000/admin` (default login `admin` / `123123`)
- Live leaderboard: `http://localhost:3000/leaderboard`
- Needs Node 20+. With no Turso settings, data goes into a local file, `db/cookdachic.db`.

Set `PUBLIC_HOST=192.168.x.x` if the QR code shows the wrong address on your network.

## Put it online for free (Render + Turso)

The game runs on **Render** (free web service) and the data lives in **Turso** (free hosted SQLite). Players only ever visit the Render address.

```
Phones / admin browser  ──►  Render (game server)  ──►  Turso (database)
```

### 1. Turso: create the database

1. Sign up at **turso.tech** and create a database (for example `nandos-game`). Pick a location near where you'll run Render (for example both in Singapore).
2. On the database's page, copy its **URL**. It starts with `libsql://`.
3. Create a **token** for the database and copy it. Treat it like a password: don't share it or put it in your code.

You don't need to create any tables. The game creates them the first time it connects.

### 2. GitHub: upload the project

1. Create a new **private** repository on github.com, for example `nandos-game`.
2. In this folder, run:

   ```powershell
   git init
   git add .
   git commit -m "Nandos Game"
   git branch -M main
   git remote add origin https://github.com/<your-username>/nandos-game.git
   git push -u origin main
   ```

   `.gitignore` keeps out `node_modules` and your local test database.

### 3. Render: create the web service

**Option A, Blueprint (fastest):** on render.com choose **New → Blueprint**, connect GitHub, and pick the repo. It reads `render.yaml` and asks for these values:

| Key | Value |
|---|---|
| `TURSO_DATABASE_URL` | the `libsql://…` URL from step 1 |
| `TURSO_AUTH_TOKEN` | the token from step 1 |
| `ADMIN_USER` | your admin username |
| `ADMIN_PASS` | a strong admin password |

**Option B, by hand:** choose **New → Web Service**, pick the repo, and set:
- Runtime: **Node**
- Build command: `npm install`
- Start command: `npm start`
- Instance type: **Free**
- Environment variables: the four in the table above, plus `NODE_VERSION` = `22`

### 4. Try it

1. Wait for the deploy to finish. The log should say `Database: Turso (libsql://…)`.
2. Open `https://<your-service>.onrender.com/admin`, log in, and add your outlets on the **Outlets** tab.
3. Open `https://<your-service>.onrender.com/?order=DEMO1` and host a game. QR codes automatically use the Render address and work on mobile data.

### Things to know on the free plan

- **Waking up:** Render puts free services to sleep after about 15 minutes without visitors. The next visit takes up to a minute to load. Open the site a minute before you demo it.
- **Live games are lost on sleep or redeploy.** Saved data in Turso (players, groups, outlets, scores) is not.
- **Wrong Turso settings:** the Render log shows "Could not connect to the database" and the service won't start. Re-check the URL and token in Render's Environment settings.
- **Updating:** push to GitHub, and Render redeploys automatically.

## Database

Same tables locally and on Turso (`db/schema.sql`):

| Table | What it holds |
|---|---|
| `players` | `player_id`, phone (unique, so one row per phone), name |
| `outlets` | `outlet_id`, name, `deleted_at` (outlets with past games are hidden, not erased) |
| `game_groups` | `group_id`, group name, `host_player_id`, `outlet_id`, `order_id` (one group per order), competitive played + when, competitive average score |
| `competitive_scores` | each player's rank, total score and Perfect count from their group's competitive game |

Add outlets from the admin page. Or from the command line, which uses Turso if the `TURSO_*` variables are set and the local file otherwise:

```powershell
npm run add-outlet -- "Outlet name"
```

## Admin page

`/admin`: players and groups (rename), outlets (add, rename, delete) and a leaderboard of competitive games (filter by outlet and dates).

`/leaderboard`: public live ranking of the top 10 groups by competitive average (lowest wins), for one outlet or all, and for all time, today, this week (Monday to Sunday), the last 7 or 30 days, or a chosen date range. A group that comes back with a new order (same host phone number and group name) is shown once, with its best score. After a competitive game, the results screen has a "Hall of Flame" button that opens it for the group's outlet and this week, with the group's own place at the bottom and a switch to all outlets. Updates by itself when a group finishes a competitive game.

Change the default login with `ADMIN_USER` / `ADMIN_PASS`. Logins last 12 hours and end when the server restarts. After 10 wrong attempts from one address, logins are blocked for 15 minutes.

## Modes

The host picks a mode in the lobby before Start is enabled.

- **Casual:** solo or together, unlimited replays, nothing saved.
- **Competitive:** needs 2+ players and can only be played once per group. Each player's score and the group average are saved.

Up to 10 players per group.

## Test

```powershell
npm test
```

Checks every scoring zone boundary and the database rules, using a temporary in-memory database.

## How a round plays

Players press and hold **Hold to cook** (they can start during the 3-2-1). At GO a cloud of smoke covers the chicken, so nobody can judge it by eye. A bell dings when the hold reaches the perfect moment, which is random for every player and every round. Letting go locks in the cook time. On the round result the smoke clears to show how your chicken came out.

## Known limits (fine for a showcase)

- **Order IDs** come from `?order=` and can be made up. A real version would use a signed ID from the ordering system.
- **The bell timing** for the current round is sent to phones when the round starts, so a technical player could find it in the browser's developer tools.
