# dsh-power-button

Apple 风格的 dsh Web GUI 电源控件：侧栏页脚的液态玻璃胶囊，**轻点 = 关机 dsh，右滑 = 重启 dsh**。

![浅色预览](docs/preview-light.png)

> 静态预览图为浅色/深色主题示意（`node scripts/preview.mjs` 可重新生成）。

## 功能

| 位置 | 操作 | 结果 |
| --- | --- | --- |
| 宽侧栏（`sidebar.footer.action`，44px 玻璃胶囊） | 轻点（位移 <6px 且 <500ms；或键盘 Enter/Space） | **关机**：`POST /api/dsh-power/shutdown` → 全屏「正在关机…」→「dsh 已关闭」 |
| 同一胶囊 | 按住右滑到 86%（行程 = 胶囊宽 − 44px），或滑过 45% 且甩速 >700px/s 后松手 | **重启**：`POST /api/dsh-power/restart` →「正在重启 dsh…」→ 新进程就绪后自动刷新页面 |
| 同一胶囊 | 未到阈值松手 / 纵向滑动 | 回弹，不发请求 |
| 窄轨道（56px 侧栏，36×36 圆钮） | 轻点 / Enter/Space | **关机** |
| 同一圆钮 | 向右滑过 86%（72px 行程）或轻甩后松手 | **重启**（跟手微移 ≤8px，出现「右滑重启 / 松开重启」提示） |

键盘：Tab 聚焦后 Enter/Space 关机；控件上按 `R` 重启；按住 `ArrowRight` 进入武装态、松开重启。

胶囊标签随宽度自适应：≥176px 单行「轻点关机 · 右滑重启」；106–175px 两行「轻点关机 / 右滑重启」；更窄时只留把手（`aria-label` 不变）。拖动时有抬升、果冻形变、橡皮筋越界、透镜遮罩；支持 `prefers-reduced-motion` / `prefers-reduced-transparency` / `prefers-contrast` 降级，亮/暗主题自动跟随 dsh（`body[data-ds-dark-theme]`）。

全屏遮罩（`shell.overlay`）只做过程/结果屏：正在关机 → dsh 已关闭（带「好」）；正在重启 → 新 PID 上线且首页就绪后自动刷新；失败显示原因与日志路径（带「好」）。

## 安装

要求：dsh 0.2.x（已在 0.2.0-rc.2 的 `web` profile 验证）、Node.js 22+、Windows / macOS / Linux。

### 方式 A：安装脚本（推荐）

把本仓库放到任意固定目录（如 `~/.dsh/plugins/dsh-power-button`）后：

```bash
cd dsh-power-button
node scripts/install.mjs
```

脚本会：校验插件自身 → 备份 `<profile>/package.json` → 写入 `dependencies["dsh-power-button"] = "link:<插件绝对路径>"` → `dsh.profile.bundles` 追加 `"dsh-power-button"` → 建立 `node_modules/dsh-power-button` 链接（Windows 用 junction，免管理员）。任何一步失败自动还原。

可用环境变量：`DSH_HOME`（默认 `~/.dsh`）、`DSH_POWER_PROFILE`（默认 `<DSH_HOME>/profiles/web`）。

### 方式 B：手工安装

1. `C:/.../.dsh/profiles/web/package.json` 的 `dependencies` 加 `"dsh-power-button": "link:<插件绝对路径>"`，`dsh.profile.bundles` 末尾加 `"dsh-power-button"`。
2. 建立 `profiles/web/node_modules/dsh-power-button` → 插件目录的链接（junction / symlink）。
3. 重启 dsh（`dsh --profile web`）或在 profile 热重载生效后刷新页面。

卸载：`node scripts/install.mjs --uninstall`（移除依赖、bundles 条目与链接，不改动其它插件）。

## 配置

`cordis.patch.yml` 的插入行：

```yaml
- insert:
    - id: power-control
      name: dsh-power-button
      config:
        noOpen: true   # 重启拉起新 dsh 时附加 --no-open（默认 true）
        delayMs: 150   # 回完 HTTP 202 后等多久再调用 appExit(0)
```

## 工作方式

- **宿主半边**（`lib/index.js`，ESM）：注册 exact 路由 `GET /api/dsh-power/ping`、`POST /api/dsh-power/shutdown`、`POST /api/dsh-power/restart`（另有 `/dsh-power/*` 别名）。仅接受本机请求：Host ∈ `localhost` / `127.0.0.1` / `[::1]`，remoteAddress 必须是回环；POST 必须带 `x-dsh-power: 1`，带 Origin 时必须同源；方法不符 405，进行中重复请求 409。关机走 dsh 自身关闭链路 `ctx.get('appExit')(0)` → 根 fiber dispose（webserver 关监听、断连接）→ 进程自然退出，5s 强杀兜底。
- **重启**（`lib/restart-worker.mjs`）：先 spawn 一个 detached 的 Node 看门狗（继承当前 dsh 的 `process.execPath`、argv、env、cwd），host 150ms 后 `appExit(0)`；看门狗等旧 PID 退出（≤15s）→ 等端口释放（≤15s）→ `spawn(node, [bin, ...args, '--no-open'])` → 轮询 ping 确认健康（≤30s），新进程启动即退出会快速判失败。
- **客户端半边**（`lib/client.js`，`window.__ModuleLoader__` 工厂）：宽胶囊 `GlassSlider`、窄轨 `RailPowerButton`、过程屏 `OverlayPower`、弹簧物理与状态机、覆盖层遮挡兜底、重启就绪门。
- **就绪门**：重启后 ping 恢复只说明宿主机路由已应答，首页可能还差几百毫秒。客户端每 300ms 发同源 `fetch('/', { method:'GET', cache:'no-store', redirect:'manual' })`，只有 2xx 才 `location.reload()` 一次；401 / 404 / 3xx / 网络错继续等，总超时 20s 后显示 failed。
- **覆盖层遮挡兜底**：若有 `position:fixed` 且 z-index 更高的浮层（如桌宠热区）盖住控件，插件在 `document` 捕获阶段按实时 `getBoundingClientRect()` 接管落在控件内的指针手势并转发给控件状态机；命中范围之外一律放行。
- **运行时文件**（`$DSH_HOME/power-control`，默认 `~/.dsh/power-control`）：`restart.log`、`server.log`（新 dsh 的 stdout/stderr）、`last.json`（最近一次重启阶段/结果）。

> 注意：关机/重启会结束 dsh 内的全部会话与子进程；重启后如需登录，用 dsh 启动时打印的带 `?token=` 的链接重新打开即可。

## 开发

```bash
node scripts/selftest.mjs           # 115 项离线自测（宿主路由 24 / worker 真进程 E2E 8 / 客户端假 React+虚拟时钟 51 / 就绪门 9 / 覆盖层遮挡 23）
node scripts/preview.mjs [输出目录] # 生成浅/深色静态预览页，并用本机 Chrome/Edge 无头截图到 preview/
```

## 设计参考

- [dickwu/apple-design-skill](https://github.com/dickwu/apple-design-skill) — Apple HIG 规则与设计 token（44px 命中、35% 调暗层、blur 20–40、sat 1.2–1.5、0.3–0.4s `cubic-bezier(.32,.72,0,1)`、弹簧参数）。
- [carlotezzele/ios-call-slider](https://github.com/carlotezzele/ios-call-slider) — iOS 液态玻璃滑动条（把手抬升 1.2 / 果冻 / 阈值 0.86 / 弹簧 `back[420,33] home[300,34] lift[600,25] jelly[240,8.5]`）的 MIT 思路与参数。
- [VII-Cae/hyalite--liquid-glass](https://github.com/VII-Cae/hyalite--liquid-glass) — 液态玻璃 Web Component（备选方案，未直接采用）。
- [AshleyLv/vue-drag-verify](https://github.com/AshleyLv/vue-drag-verify) — 拖动-回弹-阈值判定的交互思路。

## 许可

[MIT](LICENSE)
