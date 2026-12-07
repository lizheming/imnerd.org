'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('pg');

// A cursor keeps large post bodies and audit records out of memory between batches.
const batchSize = 250;

const sqliteTypes = {
  int2: 'INTEGER',
  int4: 'INTEGER',
  int8: 'INTEGER',
  bool: 'INTEGER',
  float4: 'REAL',
  float8: 'REAL',
  bytea: 'BLOB',
  bpchar: 'TEXT',
  varchar: 'TEXT',
  text: 'TEXT',
  uuid: 'TEXT',
  json: 'TEXT',
  jsonb: 'TEXT',
  date: 'TEXT',
  timestamp: 'TEXT',
  timestamptz: 'TEXT',
  numeric: 'TEXT'
};

class MigrationError extends Error {}

function identifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

function connectionOptions(env) {
  const sslMode = env.FK_DB_SSL;
  const sslModes = new Map([
    ['disable', false],
    ['false', false],
    ['0', false],
    ['require', { rejectUnauthorized: false }],
    ['true', { rejectUnauthorized: false }],
    ['1', { rejectUnauthorized: false }],
    ['verify-full', { rejectUnauthorized: true }]
  ]);
  if (sslMode && !sslModes.has(sslMode)) {
    throw new MigrationError('FK_DB_SSL 必须为 disable、require 或 verify-full。');
  }
  const options = { connectionTimeoutMillis: 10000 };
  const connectionString = env.DATABASE_URL || env.POSTGRES_URL;
  if (env.FK_DB_HOST) {
    Object.assign(options, {
      host: env.FK_DB_HOST,
      port: env.FK_DB_PORT,
      database: env.FK_DB_DATABASE,
      user: env.FK_DB_USER,
      password: env.FK_DB_PASSWORD,
      ssl: sslModes.get(sslMode) ?? { rejectUnauthorized: false }
    });
  } else if (connectionString) {
    options.connectionString = connectionString;
    options.ssl = sslModes.get(sslMode);
  } else {
    throw new MigrationError('请通过 FK_DB_* 或 DATABASE_URL 提供 PostgreSQL 连接。');
  }
  return options;
}

async function readSchema(source, schema) {
  const { rows: tables } = await source.query(`
    SELECT c.oid, c.relname AS name, c.relkind AS kind, c.relispartition AS partition
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'f', 'm')
    ORDER BY c.relname
  `, [schema]);
  if (!tables.length) {
    throw new MigrationError(`PostgreSQL schema ${schema} 未找到可迁移的表。`);
  }
  const tableIds = tables.map(table => table.oid);
  const { rows: columns } = await source.query(`
    SELECT a.attrelid AS table_id, a.attname AS name, t.typname AS type,
           a.attnotnull AS required, a.attgenerated AS generated,
           pg_get_expr(d.adbin, d.adrelid) AS default_sql,
           pg_get_serial_sequence(format('%I.%I', $2::text, c.relname), a.attname) AS sequence
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attrelid, a.attnum
  `, [tableIds, schema]);
  const { rows: indexes } = await source.query(`
    SELECT i.indrelid AS table_id, c.relname AS name, i.indisprimary AS primary,
           i.indisunique AS "unique", am.amname AS method,
           i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
             OR i.indnkeyatts <> i.indnatts OR NOT i.indisvalid
             OR COALESCE((to_jsonb(i)->>'indnullsnotdistinct')::boolean, false) AS unsupported,
           ARRAY(
             SELECT a.attname::text
             FROM unnest(i.indkey) WITH ORDINALITY AS k(num, pos)
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.num
             ORDER BY k.pos
           ) AS columns,
           ARRAY(SELECT (flag & 1) <> 0 FROM unnest(i.indoption) AS flags(flag)) AS descending
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    WHERE i.indrelid = ANY($1::oid[])
    ORDER BY c.relname
  `, [tableIds]);
  const { rows: constraints } = await source.query(`
    SELECT conrelid AS table_id, conname AS name, contype AS type,
           pg_get_expr(conbin, conrelid) AS expression
    FROM pg_constraint
    WHERE conrelid = ANY($1::oid[]) AND contype NOT IN ('p', 'u', 'n')
    ORDER BY conname
  `, [tableIds]);

  return tables.map(table => {
    if (table.kind !== 'r' || table.partition) {
      throw new MigrationError(`表 ${table.name} 的类型暂无法转换为 SQLite。`);
    }
    return {
      ...table,
      columns: columns.filter(column => column.table_id === table.oid),
      indexes: indexes.filter(index => index.table_id === table.oid),
      constraints: constraints.filter(constraint => constraint.table_id === table.oid)
    };
  });
}

function convertDefault(column) {
  if (!column.default_sql || column.sequence) return '';
  const value = column.default_sql;
  const literal = value.match(/^(NULL|-?\d+(?:\.\d+)?|'(?:[^']|'')*')(?:::(?:smallint|integer|bigint|text|character varying))?$/i);
  if (literal) return ` DEFAULT ${literal[1]}`;
  if (/^(true|false|CURRENT_TIMESTAMP)$/i.test(value)) return ` DEFAULT ${value}`;
  throw new MigrationError(`字段 ${column.name} 的 PostgreSQL 默认值暂无法迁移。`);
}

function convertConstraint(constraint, columns) {
  // The PostgreSQL installation uses CHECK constraints for unsigned IDs imported from MySQL.
  const comparison = constraint.expression?.match(
    /^\(\(("(?:[^"]|"")+"|\w+) >= 0\) AND \(\1 <= '?(\d+)'?(?:::bigint)?\)\)$/
  );
  const column = columns.find(item => comparison && [item.name, identifier(item.name)].includes(comparison[1]));
  if (constraint.type !== 'c' || !column) {
    throw new MigrationError(`约束 ${constraint.name} 暂无法转换为 SQLite。`);
  }
  const name = identifier(column.name);
  return `CONSTRAINT ${identifier(constraint.name)} CHECK (${name} >= 0 AND ${name} <= ${comparison[2]})`;
}

function createTable(target, table) {
  for (const index of table.indexes) {
    if (index.unsupported || index.method !== 'btree') {
      throw new MigrationError(`索引 ${index.name} 暂无法转换为 SQLite。`);
    }
  }
  const primary = table.indexes.find(index => index.primary);
  const definitions = table.columns.map(column => {
    if (!Object.hasOwn(sqliteTypes, column.type) || column.generated) {
      throw new MigrationError(`表 ${table.name} 的字段 ${column.name} 暂无法转换为 SQLite。`);
    }
    const type = sqliteTypes[column.type];
    const isSerial = column.sequence && type === 'INTEGER' &&
      primary?.columns.length === 1 && primary.columns[0] === column.name;
    if (column.sequence && !isSerial) {
      throw new MigrationError(`表 ${table.name} 的序列字段 ${column.name} 不是整数主键。`);
    }
    const key = isSerial ? ' PRIMARY KEY AUTOINCREMENT' : '';
    const required = column.required ? ' NOT NULL' : '';
    return `${identifier(column.name)} ${type}${key}${required}${convertDefault(column)}`;
  });
  if (primary && !table.columns.some(column => column.sequence)) {
    definitions.push(`PRIMARY KEY (${primary.columns.map(identifier).join(', ')})`);
  }
  definitions.push(...table.constraints.map(constraint => convertConstraint(constraint, table.columns)));
  target.exec(`CREATE TABLE ${identifier(table.name)} (${definitions.join(', ')})`);
}

function sqliteValue(value, column) {
  if (value === null) return null;
  switch (sqliteTypes[column.type]) {
    case 'INTEGER':
      return column.type === 'bool' ? BigInt(value === 'true') : BigInt(value);
    case 'REAL': {
      const number = Number(value);
      if (!Number.isFinite(number)) {
        throw new MigrationError(`字段 ${column.name} 含 SQLite 无法保真的浮点数。`);
      }
      return number;
    }
    default:
      return value;
  }
}

async function copyTable(source, target, schema, table) {
  const name = identifier(table.name);
  const qualified = `${identifier(schema)}.${name}`;
  const fields = table.columns.map(column => identifier(column.name));
  // PostgreSQL's text representation preserves timestamps and JSON without a JS Date/JSON round trip.
  const select = fields.map((field, index) => table.columns[index].type === 'bytea' ? field : `${field}::text`);
  const parameters = fields.map(() => '?').join(', ');
  const insert = target.prepare(`INSERT INTO ${name} (${fields.join(', ')}) VALUES (${parameters}) RETURNING *`);
  insert.setReadBigInts(true);
  await source.query(`DECLARE firekylin_copy NO SCROLL CURSOR FOR SELECT ${select.join(', ')} FROM ONLY ${qualified}`);
  let copied = 0;
  for (;;) {
    const { rows } = await source.query({ text: `FETCH FORWARD ${batchSize} FROM firekylin_copy`, rowMode: 'array' });
    if (!rows.length) break;
    for (const row of rows) {
      const values = row.map((value, index) => sqliteValue(value, table.columns[index]));
      const stored = insert.get(...values);
      for (const [index, column] of table.columns.entries()) {
        const before = values[index];
        const after = stored[column.name];
        const equal = Buffer.isBuffer(before) ? before.equals(after) : before === after;
        if (!equal) {
          throw new MigrationError(`表 ${table.name} 的字段 ${column.name} 迁移前后值不一致。`);
        }
      }
      copied += 1;
    }
  }
  await source.query('CLOSE firekylin_copy');
  const { rows: [expected] } = await source.query(`SELECT COUNT(*) AS count FROM ONLY ${qualified}`);
  const { count } = target.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get();
  if (BigInt(expected.count) !== BigInt(copied) || count !== copied) {
    throw new MigrationError(`表 ${table.name} 迁移前后记录数不一致。`);
  }
  for (const index of table.indexes.filter(item => !item.primary)) {
    const key = index.columns.map((column, position) => {
      return `${identifier(column)}${index.descending[position] ? ' DESC' : ''}`;
    }).join(', ');
    target.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${identifier(index.name)} ON ${name} (${key})`);
  }
  return copied;
}

async function copySequence(source, target, table) {
  const column = table.columns.find(item => item.sequence);
  if (!column) return;
  const { rows: [sequence] } = await source.query(`
    SELECT seqincrement::text AS step, seqcycle AS cycle
    FROM pg_sequence
    WHERE seqrelid = $1::regclass
  `, [column.sequence]);
  if (sequence.step !== '1' || sequence.cycle) {
    throw new MigrationError(`表 ${table.name} 的序列无法转换为 SQLite 自增主键。`);
  }
  // pg_get_serial_sequence returns SQL-quoted schema and sequence identifiers.
  const { rows: [state] } = await source.query(`SELECT last_value::text, is_called FROM ${column.sequence}`);
  const last = BigInt(state.last_value) - BigInt(!state.is_called);
  const update = target.prepare('UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?');
  if (!update.run(last, table.name).changes && last > 0n) {
    target.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table.name, last);
  }
}

async function migrate(source, target, configuredSchema) {
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await source.query(`
    SET LOCAL DateStyle = 'ISO, YMD';
    SET LOCAL TIME ZONE 'UTC';
    SET LOCAL standard_conforming_strings = on;
    SET LOCAL row_security = off;
  `);
  const { rows: [current] } = await source.query('SELECT current_schema() AS schema');
  const schema = configuredSchema || current.schema;
  const tables = await readSchema(source, schema);
  target.exec('BEGIN');
  const counts = [];
  for (const table of tables) {
    try {
      createTable(target, table);
      const count = await copyTable(source, target, schema, table);
      await copySequence(source, target, table);
      counts.push([table.name, count]);
    } catch (error) {
      const reason = error instanceof MigrationError ? error.message : error.code || error.name;
      throw new MigrationError(`迁移表 ${table.name} 失败（${reason}）。`);
    }
  }
  const integrity = target.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
    throw new MigrationError('SQLite 完整性检查失败。');
  }
  await source.query('COMMIT');
  target.exec('COMMIT');
  return counts;
}

async function main() {
  const destination = path.resolve(process.argv[2] || process.env.FK_DB_PATH || 'data/firekylin.sqlite');
  if (path.extname(destination) !== '.sqlite') {
    throw new MigrationError('目标数据库文件必须以 .sqlite 结尾。');
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (fs.existsSync(destination + suffix)) {
      throw new MigrationError(`目标路径已存在 SQLite 文件或日志：${destination + suffix}`);
    }
  }
  const source = new Client(connectionOptions(process.env));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(destination), '.firekylin-sqlite-'));
  const temporaryFile = path.join(staging, 'firekylin.sqlite');
  try {
    await source.connect();
    fs.closeSync(fs.openSync(temporaryFile, 'wx', 0o600));
    const target = new DatabaseSync(temporaryFile);
    let counts;
    try {
      counts = await migrate(source, target, process.env.FK_DB_SCHEMA);
    } finally {
      target.close();
    }
    // Hard-link publication is atomic and fails if another process has created the destination.
    fs.linkSync(temporaryFile, destination);
    for (const [table, count] of counts) {
      console.log(`${table}\t${count}`);
    }
    const total = counts.reduce((sum, [, count]) => sum + count, 0);
    console.log(`已迁移 ${counts.length} 张表、${total} 条记录到 ${destination}`);
  } finally {
    try {
      await source.end();
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  const reason = error instanceof MigrationError ? error.message : error.code || error.name;
  console.error(`PostgreSQL 到 SQLite 迁移失败（${reason}）。`);
  process.exitCode = 1;
});
