const fs = require('node:fs');
const path = require('node:path');

const prefix = process.env.FK_DB_PREFIX ?? 'fk_';
const isVercel = process.env.VERCEL === '1';
const sqlitePath = process.env.FK_DB_PATH || 'data/firekylin.sqlite';

if (!isVercel && process.env.FIREKYLIN_PROJECT_PATH) {
  if (path.extname(sqlitePath) !== '.sqlite') {
    throw new Error('FK_DB_PATH 必须以 .sqlite 结尾');
  }
  const sqliteFile = path.resolve(process.env.FIREKYLIN_PROJECT_PATH, sqlitePath);
  if (!fs.statSync(sqliteFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`找不到 SQLite 数据库 ${sqliteFile}，请先运行 npm run migrate:sqlite`);
  }
  require('./plugins/legacy-static')(global.think?.app);
}

module.exports = {
  plugins: [
    require('firekylin-plugin-comment-import'),
    require('firekylin-plugin-friend-links'),
    require('firekylin-plugin-say'),
    require('firekylin-plugin-markdown-route'),
  ],
  widgets: [
    './widgets/index.js'
  ],
  "server": {
    "host": "0.0.0.0",
    "port": 8360,
    "proxy": true
  },
  migrations: 'external',
  database: {
    type: 'sqlite',
    path: sqlitePath,
    prefix,
  }
};

// Firekylin marketplace plugin imports (for Vercel bundling)
require('firekylin-plugin-ai-provider-openai');
// End Firekylin marketplace plugin imports
