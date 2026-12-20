# dsh-power-button 安装教程

Apple 风格电源控件：dsh 侧栏页脚一个玻璃胶囊，**轻点 = 关机，右滑 = 重启**。

## 1. 准备

- 能正常启动的 dsh（0.2.x，已在 0.2.0-rc.2 的 `web` profile 验证），命令大致是 `dsh --profile web` 或 `node <dsh安装目录>/lib/bin.js --profile web`
- Node.js 22 及以上（`node -v` 确认）
- 浏览器打开过 `http://127.0.0.1:3080`，已有 `~/.dsh/profiles/web`（Windows 是 `C:\Users\<你>\.dsh\profiles\web`）

## 2. 解压到固定目录

把 zip 解压到一个不会随便移动的地方，例如：

- Windows：`C:\Users\<你>\.dsh\plugins\dsh-power-button`
- macOS / Linux：`~/.dsh/plugins/dsh-power-button`

解压后目录里应能看到 `lib/`、`scripts/`、`README.md`、`INSTALL.md`、`package.json`、`cordis.patch.yml`、`LICENSE` 等。

## 3. 安装插件

在解压后的插件目录里打开终端：

```bash
node scripts/install.mjs
```

脚本会：校验插件 → 备份 `~/.dsh/profiles/web/package.json` → 加 `link:` 依赖 → `dsh.profile.bundles` 追加 `dsh-power-button` → 在 `profiles/web/node_modules` 里建链接。失败会自动还原。

（可选）如果 dsh 开着且支持热重载，刷新页面即可；否则在终端重启 dsh：关掉旧进程后用 `dsh --profile web` 启动。

### 手工安装（脚本失败时）

1. 编辑 `~/.dsh/profiles/web/package.json`：
   - `dependencies` 里加 `"dsh-power-button": "link:<插件绝对路径，用 / 分隔>"`
   - `dsh.profile.bundles` 末尾加 `"dsh-power-button"`
2. 在 `~/.dsh/profiles/web/node_modules/` 下建链接 `dsh-power-button` → 插件目录（Windows 用 `mklink /J` 或 `cmd /c mklink /J`，macOS/Linux 用 `ln -s`）。
3. 重启 dsh。

## 4. 怎么用

- 侧栏页脚出现玻璃胶囊「轻点关机 · 右滑重启」：
  - **轻点** = 关机：`正在关机…` → `dsh 已关闭`。想再开就在终端跑 `dsh --profile web`。
  - **按住往右滑**到 86%（显示「松开重启」）松手，或滑过半直接甩一下 = 重启：`正在重启 dsh…` → 新进程起来后页面自动刷新。
  - 没滑到阈值松手会弹回去，不发请求。
- 侧栏收起变窄时是圆形电源钮：点 = 关机，往右滑 = 重启。
- 键盘：Tab 选中胶囊后 Enter/Space = 关机；按住 `ArrowRight` 再松开 = 重启；按 `R` = 重启。
- 注意：关机会结束 dsh 里所有会话和子进程。

## 5. 验证

```bash
node scripts/selftest.mjs
```

看到 `RESULT 115/115 passed` 说明插件本体没问题。

## 6. 卸载

```bash
node scripts/install.mjs --uninstall
```

会移除依赖项、bundles 条目和链接，然后重启 dsh。

## 7. 常见问题

- **页脚没有控件**：dsh 还没重启；或 profile 的 `bundles` 里没有 `dsh-power-button`；或 `profiles/web/node_modules/dsh-power-button` 链接不可读。
- **重启后页面 401**：用 dsh 启动时打印的带 `?token=` 的链接重新打开一次。
- **重启卡住/失败**：看 `~/.dsh/power-control/restart.log` 和 `last.json`，新进程的报错在 `server.log`。
- **日志在哪**：`~/.dsh/power-control/`（`restart.log`、`server.log`、`last.json`）。
