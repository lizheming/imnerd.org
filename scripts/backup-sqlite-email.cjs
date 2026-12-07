'use strict';

const { spawn } = require('node:child_process');
const { createReadStream, createWriteStream } = require('node:fs');
const { mkdtemp, rm, stat } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { backup, DatabaseSync } = require('node:sqlite');
const { pipeline } = require('node:stream/promises');
const { createGzip } = require('node:zlib');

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

async function encryptSnapshot(source, target, recipient) {
  const child = spawn('age', ['--encrypt', '--recipient', recipient], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('age encryption failed')));
  });
  try {
    await Promise.all([
      done,
      pipeline(createReadStream(source), createGzip(), child.stdin),
      pipeline(child.stdout, createWriteStream(target, { mode: 0o600, flags: 'wx' })),
    ]);
  } catch (error) {
    child.kill();
    await Promise.allSettled([done]);
    throw error;
  }
}

async function run(env = process.env, { makeTransport, now = new Date() } = {}) {
  const sourcePath = required(env, 'FK_DB_PATH');
  if (!path.isAbsolute(sourcePath)) throw new Error('FK_DB_PATH must be absolute');
  const publicKey = required(env, 'BACKUP_AGE_RECIPIENT');
  if (!/^age1[0-9a-z]+$/.test(publicKey)) throw new Error('Expected an age public recipient');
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
    const snapshot = path.join(temp, 'snapshot.sqlite');
    const filename = 'imnerd-' + date + '.sqlite.gz.age';
    const encrypted = path.join(temp, filename);
    await snapshotDatabase(sourcePath, snapshot);
    await encryptSnapshot(snapshot, encrypted, publicKey);
    await rm(snapshot);
    const size = (await stat(encrypted)).size;
    if (!size || size > maxAttachmentBytes) throw new Error('Encrypted attachment is empty or exceeds 16 MiB');
    const mailer = makeTransport({
      host, port, secure: port === 465, requireTLS: port === 587, auth,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
    });
    try {
      const message = await mailer.sendMail({
        from, to, envelope: { from, to: [to] },
        subject: 'imnerd.org SQLite 每日备份｜' + date,
        text: '附件是加密的 SQLite 数据库快照，不包含 uploads 目录。',
        attachments: [{ filename, path: encrypted, contentType: 'application/octet-stream' }],
        disableUrlAccess: true,
      });
      if (message.accepted?.length !== 1 || message.accepted[0] !== to) {
        throw new Error('SMTP did not accept the configured recipient');
      }
    } finally {
      mailer.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  run().then(() => console.log('Encrypted SQLite backup accepted by SMTP')).catch(error => {
    console.error('SQLite backup failed:', /^[A-Z0-9_]+$/.test(error.code || '') ? error.code :
      error.message.startsWith('Missing ') || error.message.startsWith('Invalid ') ||
      /^(?:SQLite (?:source|snapshot)|age encryption|Encrypted attachment|SMTP did not|FK_DB_PATH |BACKUP_PROJECT_DIR |Expected )/.test(error.message)
        ? error.message : 'check configuration and provider status');
    process.exitCode = 1;
  });
}
module.exports = { run, snapshotDatabase };
