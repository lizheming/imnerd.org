'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { backup, DatabaseSync } = require('node:sqlite');

const maxAttachmentBytes = 16 * 1024 * 1024;

function required(env, name) {
  if (!env[name]?.trim()) throw new Error('Missing ' + name);
  return env[name].trim();
}

function emailAddress(env, name) {
  const address = required(env, name);
  if (!/^[^\s<>,;@]+@[^\s<>,;@]+$/.test(address)) throw new Error('Invalid ' + name);
  return address;
}

async function snapshotDatabase(sourcePath, targetPath) {
  if (!(await stat(sourcePath)).isFile()) throw new Error('SQLite source is not a file');
  const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 10000 });
  try {
    await backup(source, targetPath);
  } finally {
    source.close();
  }
  const target = new DatabaseSync(targetPath, { readOnly: true });
  try {
    const checks = target.prepare('PRAGMA integrity_check').all();
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok') {
      throw new Error('SQLite snapshot failed integrity check');
    }
  } finally {
    target.close();
  }
}

async function md5(file) {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function lastSent(file) {
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

async function recordSent(dir, file, hash) {
  const stage = await mkdtemp(path.join(dir, '.last-sent-'));
  try {
    const data = path.join(stage, 'md5');
    await writeFile(data, hash + '\n', { mode: 0o600, flag: 'wx' });
    await rename(data, file);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function run(env = process.env, { makeTransport, now = new Date() } = {}) {
  const sourcePath = required(env, 'FK_DB_PATH');
  if (!path.isAbsolute(sourcePath)) throw new Error('FK_DB_PATH must be absolute');
  const stateDir = required(env, 'BACKUP_STATE_DIR');
  if (!path.isAbsolute(stateDir)) throw new Error('BACKUP_STATE_DIR must be absolute');
  const to = emailAddress(env, 'BACKUP_TO');
  const from = emailAddress(env, 'BACKUP_FROM');
  const host = required(env, 'BACKUP_SMTP_HOST');
  const port = Number(env.BACKUP_SMTP_PORT || '465');
  if (port !== 465 && port !== 587) throw new Error('Expected secure SMTP port 465 or 587');
  const auth = { user: required(env, 'BACKUP_SMTP_USER'), pass: required(env, 'BACKUP_SMTP_PASS') };

  if (!makeTransport) {
    const project = required(env, 'BACKUP_PROJECT_DIR');
    if (!path.isAbsolute(project)) throw new Error('BACKUP_PROJECT_DIR must be absolute');
    const fromProject = createRequire(path.join(project, 'package.json'));
    const fromFirekylin = createRequire(fromProject.resolve('firekylin/package.json'));
    makeTransport = fromFirekylin('nodemailer').createTransport;
  }

  const date = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const temp = await mkdtemp(path.join(tmpdir(), 'imnerd-sqlite-'));
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const checkpoint = path.join(stateDir, 'last-sent.md5');
    const filename = 'imnerd-' + date + '.sqlite';
    const snapshot = path.join(temp, filename);
    await snapshotDatabase(sourcePath, snapshot);
    const hash = await md5(snapshot);
    if (hash === await lastSent(checkpoint)) return 'unchanged';
    const size = (await stat(snapshot)).size;
    if (!size || size > maxAttachmentBytes) throw new Error('SQLite attachment is empty or exceeds 16 MiB');
    const mailer = makeTransport({
      host, port, secure: port === 465, requireTLS: port === 587, auth,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
    });
    try {
      const message = await mailer.sendMail({
        from, to, envelope: { from, to: [to] },
        subject: 'imnerd.org SQLite 每日备份｜' + date,
        text: '附件是 SQLite 数据库快照，不包含 uploads 目录。',
        attachments: [{ filename, path: snapshot, contentType: 'application/vnd.sqlite3' }],
        disableUrlAccess: true,
      });
      if (message.accepted?.length !== 1 || message.accepted[0] !== to) {
        throw new Error('SMTP did not accept the configured recipient');
      }
    } finally {
      mailer.close();
    }
    await recordSent(stateDir, checkpoint, hash);
    return 'sent';
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  run().then(status => console.log(status === 'sent' ?
    'SQLite backup accepted by SMTP' : 'SQLite snapshot unchanged, no email sent')).catch(error => {
    console.error('SQLite backup failed:', /^[A-Z0-9_]+$/.test(error.code || '') ? error.code :
      error.message.startsWith('Missing ') || error.message.startsWith('Invalid ') ||
      /^(?:SQLite (?:source|snapshot|attachment)|SMTP did not|FK_DB_PATH |BACKUP_STATE_DIR |BACKUP_PROJECT_DIR |Expected )/.test(error.message)
        ? error.message : 'check configuration and provider status');
    process.exitCode = 1;
  });
}
module.exports = { run, snapshotDatabase };
