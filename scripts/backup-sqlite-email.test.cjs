'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { gunzipSync } = require('node:zlib');
const { run } = require('./backup-sqlite-email.cjs');

test('snapshots open WAL writes and mails only a restorable encrypted attachment', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'imnerd-backup-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const identity = path.join(dir, 'identity');
  execFileSync('age-keygen', ['-o', identity], { stdio: 'ignore' });
  const recipient = execFileSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).trim();
  const dbPath = path.join(dir, 'live.sqlite');
  const source = new DatabaseSync(dbPath);
  t.after(() => source.close());
  source.exec("PRAGMA journal_mode=WAL; CREATE TABLE posts (title TEXT); INSERT INTO posts VALUES ('测试备份');");
  assert.ok((await stat(dbPath + '-wal')).size);
  const env = {
    FK_DB_PATH: dbPath, BACKUP_AGE_RECIPIENT: recipient, BACKUP_TO: 'owner@example.test',
    BACKUP_FROM: 'backup@example.test', BACKUP_SMTP_HOST: 'smtp.example.test',
    BACKUP_SMTP_PORT: '587', BACKUP_SMTP_USER: 'test', BACKUP_SMTP_PASS: 'test',
  };
  let attachmentPath;
  let closed = false;
  await run(env, {
    now: new Date('2026-12-06T23:00:00Z'),
    makeTransport(options) {
      assert.equal(options.requireTLS, true);
      assert.equal(options.secure, false);
      return {
        async sendMail(message) {
          assert.deepEqual(message.envelope.to, [env.BACKUP_TO]);
          assert.match(message.subject, /2026-12-07/);
          assert.equal(message.attachments.length, 1);
          attachmentPath = message.attachments[0].path;
          assert.match(attachmentPath, /\.sqlite\.gz\.age$/);
          assert.match((await readFile(attachmentPath)).toString('ascii', 0, 22), /^age-encryption\.org\/v1/);
          await assert.rejects(stat(path.join(path.dirname(attachmentPath), 'snapshot.sqlite')), { code: 'ENOENT' });
          const decrypted = execFileSync('age', ['--decrypt', '-i', identity, attachmentPath]);
          const restoredPath = path.join(dir, 'restored.sqlite');
          await writeFile(restoredPath, gunzipSync(decrypted));
          const restored = new DatabaseSync(restoredPath, { readOnly: true });
          try {
            assert.equal(restored.prepare('SELECT title FROM posts').get().title, '测试备份');
          } finally {
            restored.close();
          }
          return { accepted: [env.BACKUP_TO] };
        },
        close() { closed = true; },
      };
    },
  });
  assert.equal(closed, true);
  await assert.rejects(stat(attachmentPath), { code: 'ENOENT' });

  let attemptedSend = false;
  await assert.rejects(run({ ...env, BACKUP_AGE_RECIPIENT: 'age1invalid' }, {
    makeTransport() { attemptedSend = true; },
  }));
  assert.equal(attemptedSend, false);

  let rejectedPath;
  await assert.rejects(run(env, {
    makeTransport() {
      return {
        sendMail(message) {
          rejectedPath = message.attachments[0].path;
          return { accepted: [] };
        },
        close() {},
      };
    },
  }), /SMTP did not accept/);
  await assert.rejects(stat(rejectedPath), { code: 'ENOENT' });
});
