'use strict';
/* Deletes the SQLite database so `npm run seed` starts clean. */
const fs = require('fs');
const config = require('../src/config');
for (const suffix of ['', '-wal', '-shm']) {
  const file = config.db.file + suffix;
  if (fs.existsSync(file)) { fs.unlinkSync(file); console.log('removed', file); }
}
console.log('Database reset. Run `npm run seed` next.');
