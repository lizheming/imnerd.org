# Firekylin 博客

通过 `npm start` 启动时，项目使用 `data/firekylin.sqlite`。可用 `FK_DB_PATH` 指定其他 `.sqlite` 文件，支持绝对路径和相对于项目根目录的路径。数据库文件需要放在持久磁盘上，并由博客进程读写。

SQLite 使用 Node.js 内置的 `node:sqlite`，支持 Node.js 24.x（24.15.0 起）、25.x（25.7.0 起）以及 26 或更新的版本。

## 从 PostgreSQL 迁移

保留项目 `.env` 中的 `FK_DB_HOST`、`FK_DB_PORT`、`FK_DB_DATABASE`、`FK_DB_USER` 和 `FK_DB_PASSWORD`，然后从项目根目录运行以下命令。

```sh
FK_DB_SCHEMA=firekylin FK_DB_SSL=require npm run migrate:sqlite
npm run migrate
npm start
```

脚本使用只读一致性快照，迁移 `firekylin` schema 内的业务表。迁移通过校验后才写出目标文件，已有目标文件会保留。可在迁移命令末尾加上 `-- /path/to/snapshot.sqlite` 指定新文件，再通过 `FK_DB_PATH` 让博客使用该文件。博客通过 `FK_DB_PREFIX` 选择表前缀，默认是 `fk_`。SQLite 文件含有站点配置和用户数据，已从 Git 和 Vercel 部署中排除。

## 启用文章划词评论

项目使用外部迁移模式，启动时不会自动更新表结构。升级到 Firekylin 2.20.0 时，先备份 SQLite 数据库，在部署主机安装新版依赖后，使用与博客相同的 `FK_DB_PATH` 和 `FK_DB_PREFIX` 运行 `npm run migrate`。迁移成功后再启动新版博客。此命令会执行 Firekylin 待完成的迁移，包括为评论表添加可空的 `anchor` 字段，已有评论无需回填。

在后台「评论设置 → 展示设置」打开「划词评论」并保存。此功能默认关闭。Eureka 仅在允许评论的文章正文中启用划词，独立页面和碎语沿用原有评论方式。

## 线上部署

Vercel Functions 的可写文件系统是临时目录。线上切换到 SQLite 时，先暂停 PostgreSQL 的业务写入并重新生成一份快照，再把 SQLite 文件和应用一起迁到有持久磁盘的主机。部署后验证读写，再切换流量。

### 通过 GitHub Actions 手动部署到 Weeny

在仓库设置创建 `weeny-production` Environment，将可部署分支限制为 `main`。
按 [Weeny 官方 CI 示例](https://github.com/weeny-cloud/cli/blob/main/examples/github-actions.yml)
准备专用的部署登录凭据、已注册的 SSH 密钥和经核验的 SSH 主机指纹。不要复用个人登录或把凭据写进仓库。

在这个 Environment 下设置：

- Secrets：`WEENY_TOKEN`、`WEENY_SSH_PRIVATE_KEY`、`WEENY_KNOWN_HOSTS`
- Variable：`WEENY_SERVER`，填写现有服务器的名称或 ID

然后从 `main` 在 Actions 手动运行 **Deploy blog to Weeny**。工作流部署到已有的 `imnerd-org`，
沿用 Weeny 上保存的构建、启动和健康检查命令。锁文件只在临时目录生成，不提交仓库。
数据库和上传文件继续放在 Weeny 的持久目录。不会部署 Cloudflare Worker，也不会在合并 PR 时自动部署。

## SQLite 每日邮件备份（Weeny）

`node scripts/backup-sqlite-email.cjs` 用 SQLite Online Backup API 生成一致快照，不复制运行中的原库。快照须通过 `PRAGMA integrity_check`。若快照文件的 MD5 与上次被 SMTP 接受的备份一致，本次不发邮件；发送失败不更新 MD5。邮件附件是原始 `.sqlite` 文件，不加密，不包含 `uploads`。不要把原库、快照或 SMTP 凭据提交到 Git。

- 用能读取原库及 WAL/SHM 文件的服务账号运行，Node 版本及依赖沿用博客部署。将脚本安装到不随发布轮换删除的运维目录，`BACKUP_PROJECT_DIR` 指向当前已安装 Firekylin 的应用目录。
- 在仅管理员可访问的 systemd `EnvironmentFile` 配置 `FK_DB_PATH`（绝对路径）、`BACKUP_PROJECT_DIR`、`BACKUP_STATE_DIR`（仅服务账号可写的持久目录）、`BACKUP_TO`、`BACKUP_FROM`、`BACKUP_SMTP_HOST`、`BACKUP_SMTP_USER`、`BACKUP_SMTP_PASS`，以及可选的 `BACKUP_SMTP_PORT`（默认 465，也支持强制 STARTTLS 的 587）。只配置站点所有者的收件地址，避免抄送或自动转发。发件地址须是 SMTP 平台允许的地址。
- 用单个 systemd `Type=oneshot` 服务运行上述命令，配置 `UMask=0077`、`PrivateTmp=true` 和 `TimeoutStartSec=5min`，不要并行启动多个进程。timer 使用 `OnCalendar=*-*-* 08:17:00 Asia/Shanghai` 和 `Persistent=true`。先手动执行一次，确认收件并在另一目录执行 `sqlite3 backup.sqlite 'PRAGMA integrity_check;'`，之后再启用 timer。SMTP 接受不等于到达收件箱。附件超过 16 MiB 会让运行报错，不会上传到其他地方。
- 用 `node --test scripts/backup-sqlite-email.test.cjs` 验证在线快照、恢复及 MD5 跳过行为。
