# Firekylin 博客

通过 `npm start` 启动时，项目使用 `data/firekylin.sqlite`。可用 `FK_DB_PATH` 指定其他 `.sqlite` 文件，支持绝对路径和相对于项目根目录的路径。数据库文件需要放在持久磁盘上，并由博客进程读写。

SQLite 使用 Node.js 内置的 `node:sqlite`，支持 Node.js 24.x（24.15.0 起）、25.x（25.7.0 起）以及 26 或更新的版本。

## 从 PostgreSQL 迁移

保留项目 `.env` 中的 `FK_DB_HOST`、`FK_DB_PORT`、`FK_DB_DATABASE`、`FK_DB_USER` 和 `FK_DB_PASSWORD`，然后从项目根目录运行以下命令。

```sh
FK_DB_SCHEMA=firekylin FK_DB_SSL=require npm run migrate:sqlite
npm start
```

脚本使用只读一致性快照，迁移 `firekylin` schema 内的业务表。迁移通过校验后才写出目标文件，已有目标文件会保留。可在迁移命令末尾加上 `-- /path/to/snapshot.sqlite` 指定新文件，再通过 `FK_DB_PATH` 让博客使用该文件。博客通过 `FK_DB_PREFIX` 选择表前缀，默认是 `fk_`。SQLite 文件含有站点配置和用户数据，已从 Git 和 Vercel 部署中排除。

## 线上部署

Vercel Functions 的可写文件系统是临时目录。线上切换到 SQLite 时，先暂停 PostgreSQL 的业务写入并重新生成一份快照，再把 SQLite 文件和应用一起迁到有持久磁盘的主机。部署后验证读写，再切换流量。
