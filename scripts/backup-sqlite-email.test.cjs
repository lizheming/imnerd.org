'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { run } = require('./backup-sqlite-email.cjs');

test('mails a consistent WAL snapshot only after changes and retries failed delivery', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'imnerd-backup-test-'));
  const dbPath = path.join(dir, 'live.sqlite');
  const source = new DatabaseSync(dbPath);
  t.after(async () => {
    source.close();
    await rm(dir, { recursive: true, force: true });
  });
  source.exec("PRAGMA journal_mode=WAL; CREATE TABLE posts (title TEXT); INSERT INTO posts VALUES ('测试备份');");
  assert.ok((await stat(dbPath + '-wal')).size);
  const env = {
    FK_DB_PATH: dbPath, BACKUP_STATE_DIR: path.join(dir, 'state'), BACKUP_TO: 'owner@example.test',
    BACKUP_FROM: 'backup@example.test', BACKUP_SMTP_HOST: 'smtp.example.test',
    BACKUP_SMTP_PORT: '587', BACKUP_SMTP_USER: 'test', BACKUP_SMTP_PASS: 'test',
  };
  const checkpoint = path.join(env.BACKUP_STATE_DIR, 'last-sent.md5');
  let attachmentPath, hash;
  let sent = 0, closed = 0;
  let failSMTP = true;
  let expectedPosts = ['测试备份'];
  const overrides = {
    now: new Date('2026-12-06T23:00:00Z'),
    makeTransport(options) {
      assert.equal(options.requireTLS, true);
      assert.equal(options.secure, false);
      return {
        async sendMail(message) {
          sent++;
          assert.deepEqual(message.envelope.to, [env.BACKUP_TO]);
          assert.match(message.subject, /2026-12-07/);
          assert.equal(message.attachments.length, 1);
          attachmentPath = message.attachments[0].path;
          assert.match(attachmentPath, /\.sqlite$/);
          const bytes = await readFile(attachmentPath);
          assert.equal(bytes.subarray(0, 16).toString(), 'SQLite format 3\0');
          hash = createHash('md5').update(bytes).digest('hex');
          const restoredPath = path.join(dir, 'restored-' + sent + '.sqlite');
          await writeFile(restoredPath, bytes);
          const restored = new DatabaseSync(restoredPath, { readOnly: true });
          try {
            assert.deepEqual(restored.prepare('SELECT title FROM posts ORDER BY rowid').all().map(row => row.title),
              expectedPosts);
          } finally {
            restored.close();
          }
          return { accepted: failSMTP ? [] : [env.BACKUP_TO] };
        },
        close() { closed++; },
      };
    },
  };

  await assert.rejects(run(env, overrides), /SMTP did not accept/);
  await assert.rejects(stat(checkpoint), { code: 'ENOENT' });
  await assert.rejects(stat(attachmentPath), { code: 'ENOENT' });
  failSMTP = false;
  assert.equal(await run(env, overrides), 'sent');
  const sentHash = (await readFile(checkpoint, 'utf8')).trim();
  assert.equal(sentHash, hash);
  await assert.rejects(stat(attachmentPath), { code: 'ENOENT' });
  assert.equal(await run(env, overrides), 'unchanged');
  assert.equal(sent, 2);

  source.exec("INSERT INTO posts VALUES ('新增文章')");
  expectedPosts = ['测试备份', '新增文章'];
  failSMTP = true;
  await assert.rejects(run(env, overrides), /SMTP did not accept/);
  assert.equal((await readFile(checkpoint, 'utf8')).trim(), sentHash);
  failSMTP = false;
  assert.equal(await run(env, overrides), 'sent');
  assert.notEqual((await readFile(checkpoint, 'utf8')).trim(), sentHash);
  assert.equal(await run(env, overrides), 'unchanged');
  assert.equal(sent, 4);
  assert.equal(closed, sent);
});
