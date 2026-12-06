'use strict';
// Usage: npm run add-outlet -- "Outlet name"
// Adds to whichever database the server uses (Turso if TURSO_DATABASE_URL is set, else the local file).
// On Render, it's easier to add outlets from the admin page (/admin).
const { open, describe } = require('../db');

const name = process.argv.slice(2).join(' ').trim();
if (!name) {
  console.error('Usage: npm run add-outlet -- "Outlet name"');
  process.exit(1);
}
open()
  .then(async (s) => {
    const id = await s.addOutlet(name);
    console.log(`Added outlet ${id}: ${name}  (${describe()})`);
    s.close();
  })
  .catch((e) => { console.error('Failed:', e.message); process.exit(1); });
