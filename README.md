# 剧院满场座席核对与本地预留台

React 19 + TypeScript + Vite 交付的剧院座席核对 / 本地预留平板工作台。两层共 **9120** 座（楼下、楼上各 38 排 × 120 座），支持拖图平移、点选连座、键盘逐座移动、跳到指定排、跨层切换、跨过道拒绝、轮椅位与登记陪同位成对预留/退回、普通连座整组确认/退回，以及关页重开后的归属恢复（浏览器 `localStorage`，纯本地、无后端、无登录）。

本轮在入座席台新增**座位视线预览**：以复现附件 `public/sightline/` 的合成场馆几何与逐席视点图件为样本，在预览面板用 Canvas 按样本同一透视口径画出舞台 mesh 与前方挡板的**实际遮挡**，并用“楼层 + 排号 + 座号 + 资产 ID”标明所见；样本覆盖楼上第 7 排第 5–12 号（`B-07-05…B-07-12`，`B=Balcony 楼上`）与楼下第 7 排第 5 号（`G-07-05`，`G=Ground 楼下`），其中 `B-07-12` 为截断的损坏图件。预览具备严格的换座竞态令牌（旧图晚到一律丢弃，绝不留在新座上）、损坏分支明示“预览不可用”且保留座位选择、关闭预览后原选座操作完全不受影响。

本仓库在复现附件（`/task-input/fixture.zip` 中的基线工程）的 DOM 契约上重写了渲染与交互层，修复了基线“拖到看台边缘顿住”和“切楼后点到上一层同号座”两个问题，并满足题目给出的 768×640 Chromium + 4 倍 CPU 降速验收预算。

---

## 1. 本地启动命令

### 方式 A：开发模式（热更新）

```bash
npm install        # 已配置 npmmirror 源；本机 node_modules 已安装
npm run dev        # Vite dev server，固定 http://127.0.0.1:8765
```

### 方式 B：构建 + 静态托管（验收 / 交付的标准方式）

```bash
npm run build                 # 产物在 dist/（base ./，可放任意静态路径/子目录；public/ 下视线样本复制到 dist/sightline/）
npm run preview               # 等价于 vite preview --host 127.0.0.1 --port 8765
# 或使用题目附件 README 中的方式：
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
# 或仓库自带的零依赖静态服务器：
node tests/serve-dist.cjs 8765
```

验收脚本（基线座席台 34 项 + 视线预览 26 项）：

```bash
npm run acceptance              # 基线：拖图/连座/切楼/预留/重开（自动托管 dist）
npm run acceptance:sightline   # 视线：两轮节流协议、到画时间/收量、挡板/跨楼/破损/竞态
# 对接已运行的交付（含 Docker / npm run preview）：
BASE_URL=http://127.0.0.1:8765 npm run acceptance:sightline
```

打开 <http://127.0.0.1:8765/> 即可使用。`dist/` 为纯静态文件，也可直接托管到任意静态主机 / 对象存储 / Nginx。

### 方式 C：Docker Compose 一键启动

```bash
docker compose up --build      # 构建多阶段镜像（node:22-alpine 构建 → nginx:1.27-alpine 托管）
# 打开 http://127.0.0.1:8765/
docker compose down
```

- `Dockerfile`：多阶段构建，构建期 `npm ci && npm run build`，运行期用 `nginx.conf` 监听 **8765** 并托管 `dist`，带健康检查与 assets 长缓存。
- `docker-compose.yml`：映射 `8765:8765`，`restart: unless-stopped`，无数据库/外部依赖（数据在浏览器本地）。
- 说明：当前构建容器内没有 docker 运行时（无 `docker` CLI / `/var/run/docker.sock`），因此**镜像构建未在本环境实际执行**；Dockerfile/compose/nginx 配置已按标准多阶段写法提供，在有 Docker 的环境可直接 `docker compose up --build`。本仓库的功能与性能验收全部用 `dist` 静态产物 + Playwright 完成（见第 4 节）。

---

## 2. 测试账号与数据说明

- **本项目是纯前端本地工具，没有登录、没有测试账号、没有后端服务**，因此不存在账号密码。
- 预留数据保存在浏览器 `localStorage`，键名与复现附件完全一致：`theatre-reserved`，值为座位键字符串数组，座位键格式 `` `${level}:${row}:${col}` ``（`level` 0=楼下 / 1=楼上；`row`、`col` 为 0 基下标；界面排号/座号从 1 开始）。例如 `["0:3:4","0:3:5","1:19:10"]`。
- **新会话 / 独立浏览器存储**：冷开即为“满场样本”——两层 9120 个座位全部在模型中（首屏只挂载视口窗口内的座位），无预置订单。
- **重开核对**：使用同一浏览器资料（同一 profile）重新打开页面，`theatre-reserved` 中的预留会恢复，棕色 `sold` 标志按楼层归属显示；换浏览器/清存储则不保留（这是“本地预留台”的预期语义）。
- 验收脚本使用 `launchPersistentContext` + 临时 user-data-dir：两轮操作在同一个冷开资料内完成，随后关闭并用同一目录重开核对。

### 场地规则（与题目一致）

| 项 | 楼下（level=0） | 楼上（level=1） |
| --- | --- | --- |
| 排数 × 每排座数 | 38 × 120 | 38 × 120 |
| 过道位置（显示座号之间） | 60 与 61 之间（0 基 col 59 / 60） | 47 与 48 之间（0 基 col 46 / 47） |
| 轮椅位 W | 第 4 排第 5 号（row=3,col=4） | 第 7 排第 5 号（row=6,col=4） |
| 登记陪同位 | 同排第 6 号（row=3,col=5，虚线浅蓝 + 圆点） | 同排第 6 号（row=6,col=5） |

- 连座判定：同层、同排、列差 1 **且**在同一过道段；过道两侧即使号码连续（楼下 60/61、楼上 47/48）也拒绝并入同一组，`#result` 给出“跨过道拒绝”说明。
- 轮椅位与陪同位始终**成对**加入选中、成对写入、成对退回（点 W 或陪同任一 seat 都操作整对）。
- 普通连续座按整组确认；`退回高亮整组`（`#release`）按焦点座推导其所在连续段一次性退回；预留面板每个分组也有独立“退回”按钮。

---

## 3. 操作方式

- **拖图**：在座席图内按住拖动（鼠标/触摸均可，`touch-action:none` + 窗口级指针监听），位移直接写 `#seat-layer` 的 `transform`（合成层平移），边缘按内容边界夹紧，松手即停在最终位置；拖动距离超过 5px 时吞掉随后的 click，不会误选座位。
- **点选**：点击任意座位按钮切换选择；已预留（棕色）座不可再选，只更新焦点并提示。
- **键盘**：先聚焦座席图（`#map` 有 `tabindex="0"`）。`←/→/↑/↓` 逐座移动（出视口时最小滚动跟随），`Home/End` 到本行首/末座，`PageUp/PageDown` 按视口行数翻排，`Enter/Space` 选择焦点座；焦点座有深色描边 + 黄色光晕，且 `document.activeElement` 与 `[data-focused]`/`.focused` 同步落点。
- **跳转按钮**（沿用附件 ID）：`#ground` 楼下、`#balcony` 楼上（切楼后画面与焦点原子复位到该层首排，杜绝串层命中）、`#centre` 到过道左侧末座、`#wheel` 到轮椅位、`#last` 跳到末排末座；`#row-jump` 输入 1–38 排号 + `#row-jump-btn`（或输入框内回车）跳到指定排并保持当前座号。
- **确认/退回**：`#reserve` 确认整组预留；`#release` 退回当前高亮所在整组；`#clear-selection` 清空未确认选择；`#result` 为 `role="status"` 消息条；`#picked` 实时列出选中键。
- **座位视线预览（本轮新增）**：点工具条绿色 **`#sightline-open`「视线预览」** 打开右侧预览坞，面板按当前焦点/所选座位加载样本逐席图件；预览开着时，**直接点座席图上的任意相邻座位即换看该座**（也可用面板内 `#sightline-seat` 样本座下拉、`#sightline-prev/#sightline-next` 逐席切换）。题注用楼层色标 + `第R排 第N号` + 资产 ID 标明所见，画布左上角同时绘制样本座号；`#sightline-status` 实时给出加载/到画/不可用状态。点 `#sightline-close` 或再次操作不影响任何选座/预留。
  - 样本映射：`B-07-05…B-07-12` = **楼上**（level=1）第 7 排第 5–12 号（`B=Balcony`；`B-07-05` 即楼上轮椅 W 位），`G-07-05` = **楼下**（level=0）第 7 排第 5 号（`G=Ground`）；同号跨楼一对的视点不同，挡板投影位置与遮挡结果不同（实测 B 帧挡板可见矩形 `{x:160,y:192,w:140,h:56}`，G 帧 `{x:330,y:224,w:140,h:24}`，均在 700×315 画布、舞台裁剪 `(45,82,610,166)` 内）。
  - 竞态安全：每次换座使用单调请求令牌 + `AbortController`，响应在解析后/绘制前多次校验令牌，过期旧图只记 `discarded` 事件、绝不上画；发起新请求的同一布局帧立即清空隐藏旧画布。
  - 破损分支：`B-07-12.json` 是 8 字节截断 JSON，加载后进入 `data-state="error"`，`#sightline-status` 明示“预览不可用”及原因，画布隐藏；App 的座位选择与焦点原样保留（验收断言 `1:6:11` 仍 `aria-pressed`、`#picked` 含键），改点健康邻座立即恢复。
  - 无样本座位（样本只覆盖上述 9 个图件）显示“暂无样本视线图件”占位，不会拿别的座位旧图顶替。

---

## 4. 验证方式与实测结果（均为本机实际执行）

### 4.1 自动化验收脚本（推荐复现）

```bash
npm run build
npm run acceptance
# 或对接已运行的交付（如 docker compose / npm run preview 后）：
BASE_URL=http://127.0.0.1:8765 npm run acceptance
```

`tests/acceptance.cjs` 使用项目内 Playwright 1.65.1 启动 Chromium（本机缓存 `chromium-1255`），固定 **768×640 视口**并通过 CDP `Emulation.setCPUThrottlingRate=4` 施加四倍 CPU 降速；脚本会自动在随机空闲端口启动 `tests/serve-dist.cjs` 托管 `dist`，产出：

- `tests/results/acceptance-report.json`（完整结构化记录）
- `tests/results/acceptance-report.md`（人读报告；另存一份到 [`docs/acceptance-report.md`](docs/acceptance-report.md)）
- `tests/results/shot-*.png`（关键阶段截图）

脚本完整覆盖题目协议：冷开首个可选画面等待；同一冷开资料的两轮——R1 邻座连续点选且跨越一个视野边界（含 40 次、约 25ms 间隔拖动的刷新间隔 p95 与终点结算）、R2 楼下首排 → 楼上末排 → 立即返回（各次跳转等待、渲染/完整入窗/额外准备座位数、每轮参与显示的座位数）；两轮各自的拖动预算与切楼 450ms 预算；穷尽命中扫描（每个完整入窗座位 `elementFromPoint` 必须命中自身）；跨过道拒绝（两层各一次）；轮椅对成对预留/退回；键盘落点（坐标读数 / `.focused` / `activeElement` 三方一致）与指定排跳转；同资料关闭重开后的跨楼层同号归属。

**最后一次按 README 命令链（`npm run build && npm run acceptance` 后的同一份 `dist`，bundle `index-C0Ghpkwv.js`；验收脚本修正计数后再跑 `npm run acceptance`）的结果：34/34 检查全部通过（退出码 0），人读记录见 [`docs/acceptance-report.md`](docs/acceptance-report.md)。** 该次关键实测（768×640、CDP 4× CPU 降速）：

| 指标 | 实测 | 预算 | 结论 |
| --- | --- | --- | --- |
| 冷开 goto→首个可选画面（墙钟） | 600ms（轮询命中 376ms） | 仅记录 | — |
| 默认视图穷尽命中 | **493/493** 完整入窗座位全部命中自身 | 100% | ✅ |
| 冷开标志分辨 | 491 普通 + 1 个 `W` 轮椅 + 1 个虚线陪同 | 可分辨 | ✅ |
| R1 拖动有效刷新间隔 p95 / max | **84.3ms / 84.7ms**（派发中位约 58ms） | p95 ≤ 150ms | ✅ |
| R2 纵向拖动 p95 / max | **83.9ms / 100.4ms** | p95 ≤ 150ms | ✅ |
| 拖动结束落点 | 期望平移 (500,0) / (0,380)，实际矩阵一致且静止 | 落到最终位置 | ✅ |
| R1 邻座轮参与座图显示 | 峰值挂载 700 座；本轮累计出现过 1200 个座位键（含两次切楼）；跨边界连座为第 13 排 48–56 号共 9 座 | 记录 | ✅ |
| R1 切楼可选等待 | 216ms（去楼上）/ 149ms（回楼下） | ≤ 450ms | ✅ |
| R2 三次跳转等待 | 147ms（切楼上首排）/ 230ms（到楼上末排末座）/ 184ms（返回楼下首排） | 切楼 ≤ 450ms | ✅ |
| R2 远跳轮参与座图显示 | 每次跳转 DOM 挂载 640 座（完整入窗 493 + overscan/边缘 147）；本轮累计出现 2464 个座位键 | 记录 | — |
| 最终返回画面前额外准备座位 | 147（640 − 493） | 记录 | — |
| 过道视野穷尽命中（楼下 60/61、楼上 47/48） | 476/476、476/476 | 100% | ✅ |
| 跨楼层同号重开归属 | 6 个键（`0:19:10-12`、`1:19:10-12`）重开后均在，棕标各归其层（重开墙钟 724ms） | 正确 | ✅ |
| 全程 console error / pageerror | 0 | 0 | ✅ |

多次完整 `dist` 验收（同一交付、不同运行时刻的宿主负载波动）中，拖动 p95 落在约 **67–106ms**、切楼目标可选等待多数在 **119–340ms**（含 Playwright 点击开销的噪声运行），均满足 150ms / 450ms 预算；用 25ms 精确 in-page 派发节奏的独立探针测得拖动 p95 约 **50ms**。开发服务器（`npm run dev`，React 开发构建 + 按需转译）在 4× 降速下不代表验收产物，预算会偏紧；**验收一律以 `npm run build` 的 `dist` / Docker 产物为准**，这也与复现附件 README 的准备方式一致。

### 4.2 手动验证路径（与题目叙述对应）

1. `npm run build && node tests/serve-dist.cjs 8765`，Chromium 以 768×640 打开 <http://127.0.0.1:8765/>，DevTools 里对页面设 4× CPU 降速（或用脚本 CDP）。
2. 从图内右上向左按住拖 40 步左右：平移跟手、边缘不顿、松手停在终点；用 DevTools Performance/帧或脚本采样 `#seat-layer` 的 transform 变化间隔。
3. 点 `到过道`：楼下应停在 60/61 号过道附近；连点 60 号再点 61 号，出现“跨过道拒绝”，61 号不进入 `#picked`。切到楼上再点 `到过道`，过道在 47/48 之间，位置与楼下明显不同。
4. 点 `到轮椅位`：W（蓝）与旁边虚线陪同 6 号同时变黄选中；`确认预留` 后两者同时变棕；点回 W 后 `退回高亮整组`，两席同时恢复。
5. 键盘聚焦座席图，方向键逐座移动，观察 `#coordinates`（`层 · 行(0基) · 列(0基)`）与焦点环；在“指定排”输入 38 回车，跳到末排；按 End 到 120 号。
6. 点 `楼上` → `跳到末排`，确认 `#coordinates` 为 `1 · 37 · 119` 且末排末座可点；立即点 `楼下`，画面回到首排首座。
7. 预留若干座位后关闭标签页，用同一浏览器资料重开：棕色标志与分组记录仍在；切到另一层核对同号座位归属正确。

### 4.3 座位视线预览验收（本轮新增，本机实际执行 26/26 通过）

```bash
npm run build
npm run acceptance:sightline        # 自动在随机端口托管 dist；也可用 BASE_URL 对接已运行交付
```

`tests/acceptance-sightline.cjs` 用项目内 Playwright 1.65.1 + Chromium 159（缓存 `chromium-1255`），固定 **768×640 视口**，通过 CDP 施加 **下载 1024 KiB/s（题面 1 MB/s）、往返延迟 100ms** 的网络节流与 4× CPU 降速、禁用缓存，两个全新临时浏览器资料各做一轮冷开。产物：`tests/results/sightline-report.{json,md}`、截图 `shot-sightline-r1-ready.png`、`shot-sightline-r2-six.png`、`shot-sightline-r2-cross-g.png`、`shot-sightline-broken.png`、`shot-sightline-race.png`；人读报告同步到 [`docs/sightline-acceptance-report.md`](docs/sightline-acceptance-report.md)。功能开发期与最终 `dist`（含 testid 钩子）上**连续三次完整运行均 26/26 通过、退出码 0**；下表取其中一次典型运行（各次运行的到画时间随宿主负载波动，三次中健康座“点击→正确画面”最大约 411ms，全部 ≤750ms；R1 打开→关闭窗口的 CDP 实流量三次均为 64,644 B）。表中时间为 Node 侧“点击→轮询到正确资产上画”墙钟，收量含 CDP 线字节。

**第一轮 A（单次退出 + 180 KiB 预算）**：冷开 → 切楼上 → 指定排 7 → 点第 7 排第 5 号（键 `1:6:4`，资产 `B-07-05`）→ 打开预览 → 到画 → 关闭。

| 指标 | 实测（第二次运行） | 预算 | 结论 |
| --- | --- | --- | --- |
| 打开→正确首帧 | 289ms（页内绘制 213ms）；三次运行区间 289–383ms / 绘制 213–271ms（最终构建一次 336ms/230ms） | 仅记录 | — |
| 该逐席图响应体 / CDP 实收 | 64,417 B（62.9 KiB）/ **64,644 B（63.1 KiB）** | 打开→关闭窗口 ≤ 184,320 B（180 KiB） | ✅ |
| 打开前视线请求数 | 0（导航/点座不触发图件加载） | — | ✅ |
| 挡板位置核验 | 画布像素与样本参考渲染 **diff=0**；挡板可见矩形 `{x:160,y:192,w:140,h:56}`、深棕像素 7261、质心 (230,220)，与投影公式一致 | x≈160,y≈192 | ✅ |
| 关闭后状态/选择 | 面板卸载、`sightlineState().open=false`；`#picked="1:6:4、1:6:5"`（轮椅对）仍在、两键 `aria-pressed=true` | 选择保留 | ✅ |
| 关后继续选座 | 点 `1:6:9` 正常入组，面板不重开、新增视线请求 0 | 原操作可用 | ✅ |
| 页面脚本错误 | 0 | 0 | ✅ |

**第二轮 B（连续换看 + 750ms + 跨楼 + 破损 + 竞态）**：冷开先看同一座 `B-07-05`（打开→到画 299ms），再在同排连续换看所给六席 `B-07-06…B-07-11`（键 `1:6:5…1:6:10`），随后跨楼到同号 `G-07-05`（楼下 7 排 5 号，键 `0:6:4`）并跨楼返回 `B-07-05`，再验破损件与竞态。

| 选中步骤 | 资产 | 点击→到画 | 页内绘制 | CDP 线字节 | ≤750ms | 像素=样本参考 |
| --- | --- | --- | --- | --- | --- | --- |
| 初始同一座（打开） | B-07-05 | 299ms | 213ms | 64,644 B | ✅ | diff=0 |
| 同排六席 1/6（第6号） | B-07-06 | 229ms | 186ms | 64,647 B | ✅ | diff=0 |
| 2/6（第7号） | B-07-07 | 233ms | 191ms | 64,647 B | ✅ | diff=0 |
| 3/6（第8号） | B-07-08 | 230ms | 190ms | 64,647 B | ✅ | diff=0 |
| 4/6（第9号） | B-07-09 | 249ms | 201ms | 64,647 B | ✅ | diff=0 |
| 5/6（第10号） | B-07-10 | 266ms | 214ms | 64,645 B | ✅ | diff=0 |
| 6/6（第11号） | B-07-11 | 268ms | 205ms | 64,647 B | ✅ | diff=0 |
| 跨楼同号（楼下） | G-07-05 | 250ms | 198ms | 64,647 B | ✅ | diff=0；挡板 `{330,224,140,24}`、质心 (400,236) |
| 跨楼返回（楼上） | B-07-05 | 228ms | 188ms | 64,644 B | ✅ | diff=0；挡板回到 `{160,192,140,56}` |
| 破损后改看邻座 | B-07-11 | 232ms | 193ms | 64,647 B | ✅ | diff=0（恢复） |

专项查验：

- **挡板位置**：每帧都在页面内用样本同一投影公式（`scale=300/(z-eyeZ)`、`350+(x-eyeX)*scale`、`140+(y-eyeY)*scale`）复算，并把当前 Canvas `getImageData` 与同口径离屏参考渲染逐像素比对，全部 `diff=0`；深棕（`#493520`）像素落在期望可见矩形内。
- **跨楼错图**：`B-07-05`（楼上）与 `G-07-05`（楼下）同排同号但视点 `[0,0,0]` 与 `[-1.7,-0.32,0]` 不同，挡板投影矩形 x 相差 170px、可见高度 56 vs 24；任一楼层帧与对楼参考渲染的像素差异均为 **25,984** 像素，切换后 `data-shown-seat` 与挡板质心都跟随当前楼，无跨楼串图。
- **破损分支**：点 `1:6:11` 拉取截断的 `B-07-12.json`，171ms 内面板进入 `data-state="error"`，`#sightline-status` 明示“预览不可用：B-07-12 图件损坏或无法读取（JSON 解析失败：Unexpected end of JSON input）”；`#picked="1:6:11"`、该座 `aria-pressed=true`、`getFocus()={level:1,row:6,col:11}` 均保留；随后点 `1:6:10` 232ms 恢复正确画面。
- **换座竞态**：用 `page.route` 把旧 `B-07-05` 响应延迟 900ms，先点 `1:6:4` 再隔 40ms 点 `1:6:5`（B-07-06）；最终 `shownAsset=B-07-06`、像素匹配，遥测事件中旧 `B-07-05` 记为 `discarded`、新座 `ready`。另有 20ms 间隔连发三席（B-07-07/08/09）的重叠请求测试，最终画面固定为最后一座 B-07-09。
- **回归**：加入视线功能后重跑基线 `npm run acceptance`，仍 **34/34 全部通过（退出码 0）**，冷开穷尽命中 493/493、两轮拖动 p95 与切楼预算、预留/重开归属等均不受影响（预览默认关闭，关闭时不挂载面板、不发任何视线请求）。

手动验证路径：`npm run build && node tests/serve-dist.cjs 8765` 后用 768×640 Chromium 打开 <http://127.0.0.1:8765/>；点「楼上」→ 指定排输入 7 回车 → 点第 7 排第 5 号（W）→ 点绿色「视线预览」，应看到楼上 B-07-05 的遮挡图；依次点同排 6–12 号观察换图（12 号为损坏提示）；点「楼下」→ 排 7 → 第 5 号应看到位置不同的 G-07-05；关闭预览后继续点座/预留一切照旧。样本自带的独立参考页仍可经 `/sightline/index.html`（在支持目录索引的静态服务器下）打开对照。

---

## 5. 对外验收脚本对接契约

为兼容题目复现附件的自动化验收，本实现保留并扩展了基线 DOM 契约：

- 控件 ID：`#ground`、`#balcony`、`#centre`、`#wheel`、`#last`、`#reserve`、`#release`（另增 `#clear-selection`、`#row-jump`、`#row-jump-btn`）。
- 座席图：`#map`（`tabindex="0"`、`aria-label="座席图"`、`overflow:hidden`、`touch-action:none`）；变换层 `#seat-layer`（transform 平移）。
- 座位：每个已挂载座位是真实 `<button>`，带 `data-seat="level:row:col"`、`data-level/data-row/data-col/data-kind`、`aria-label="第R排N号"`（R/N 从 1 开始）、`aria-pressed`；类名含 `seat` 及状态类 `wheel`（W 文本）、`companion`、`sold`（已预留棕）、`selected`、`focused`。
- 读数：`#coordinates` 文本 `level · focusRow · focusCol`（0 基）；`#window` 为视口滚动格数；`#picked` 为选中键 `、` 连接；`#result` 为消息。
- 存储：`localStorage['theatre-reserved']` = 座位键 JSON 数组（与基线同键同格式）。
- 页面还暴露 `window.__SEAT_DESK__`（`telemetry.stats` 实时渲染/完整入窗/额外准备计数、`telemetry.geometry` 几何函数与常量、`getReserved/getSelection/getFocus`），供验收脚本读取，不影响业务。
- 视线预览契约（本轮新增）：工具条 `#sightline-open`（`aria-expanded`）打开面板；面板 `#sightline-panel[data-state="closed|loading|ready|error|no-data"][data-target-key][data-shown-seat]`，内含 `#sightline-close`、`#sightline-caption`（楼层/排/号/资产 ID）、`#sightline-canvas`（700×315 后备像素，ready 时才取消 `hidden`，带 `data-shown-seat`）、`#sightline-status`（`role="status"`，损坏文案含“预览不可用”）、`#sightline-seat` 样本座下拉与 `#sightline-prev/#sightline-next`。
- 视线遥测钩子：`window.__SIGHTLINE__` 提供 `state`（`{open,phase,key,assetId,shownAsset,begin,finish,seat,lastError}`）、`events[]`（每次请求的 `seq/key/assetId/outcome(ready|error|no-data|discarded)/requestedAt/settledAt/drawMs/bodyBytes/transferSize/error`）、`reset()`、`getLastView()`、`getLastProjectedBarriers()`、`open()/close()`；并保留与样本参考页同名的 `window.sightlineState()` → `{open,shown,finish,begin,seat}`。图件静态路径为 `sightline/<资产ID>.json`（`public/sightline/` 原样进 `dist` 与 Docker 镜像）。

性能实现要点：

1. **虚拟窗口**：只挂载视口 + 2 格 overscan 内的座位（768×640 下约 640 个按钮，而不是 9120/4560 个），所有完整入窗座位均为可命中的真实按钮；窗口范围由几何函数 `xOf/yOf`（含两层不同过道偏移）推导。
2. **拖动零 React 渲染**：pointermove 中只做数值夹紧与 `layer.style.transform` 直写（`translate3d` + `will-change:transform` + `contain:paint` 合成层）；虚拟窗口提交节流到 80ms 且松手立即提交；`SeatButton` 经 `React.memo` 包裹，已挂载座位在拖动中不重渲染。
3. **切楼原子化**：楼层为单一状态，`#seat-layer` 以 `key=level` 原子换层，切楼即复位视口/焦点，所有选择与键都带当前层前缀，根除“点到上一层同号座”。
4. **计数不触发布局**：渲染数/完整入窗数由几何关系计算，避免拖动帧对数百按钮 `getBoundingClientRect` 强制同步布局。

---

## 6. 目录结构

```
.
├── Dockerfile              # 多阶段构建：node:22-alpine 构建 → nginx:1.27-alpine 托管
├── docker-compose.yml      # 一键启动，端口 8765
├── nginx.conf              # 静态托管 / assets 缓存 / SPA 兜底 / gzip
├── index.html
├── vite.config.ts          # base './'，dev/preview 固定 127.0.0.1:8765
├── tsconfig.json
├── package.json
├── .npmrc                  # npmmirror 源
├── src
│   ├── main.tsx
│   ├── App.tsx            # 状态、规则接线、 desk UI、持久化、__SEAT_DESK__、视线预览开关/目标
│   ├── style.css          # 紧凑 768×640 布局、全部状态标志样式、视线预览坞样式
│   ├── telemetry.ts       # 验收遥测（实时计数/跳转记录/几何常量）
│   ├── model/theatre.ts   # 9120 座模型、过道/连座/轮椅对/分组/存储纯函数
│   ├── model/sightline.ts # 座位键↔样本资产映射（B=楼上/G=楼下 第7排）、图件 URL、类型
│   ├── sightline/
│   │   ├── renderSightline.ts      # 忠实移植样本 app.js 的挡板透视投影与 Canvas 绘制
│   │   └── sightlineTelemetry.ts   # __SIGHTLINE__ / sightlineState 钩子与逐请求记录
│   └── components/
│       ├── SeatMap.tsx           # 虚拟窗口、拖拽、键盘、焦点、命中
│       └── SightlinePreview.tsx   # 预览面板：令牌竞态、Abort、损坏分支、题注/控件
├── public/sightline/      # 复现附件样本：B-07-05…12、G-07-05 逐席图件 + B-07 聚合包 + 参考页
├── tests
│   ├── acceptance.cjs           # 基线题目协议的 Playwright 验收（34 项检查 + 指标报告）
│   ├── acceptance-sightline.cjs # 视线两轮协议（26 项检查 + 到画/收量/挡板/跨楼/破损/竞态报告）
│   ├── serve-dist.cjs      # 零依赖 dist 静态服务器
│   └── results/            # 运行产物（报告 JSON/MD、截图；已 gitignore）
└── docs/acceptance-report.md / sightline-acceptance-report.md  # 最近两次实跑的人读报告
```

## 7. 运行环境

- 已验证：Node v22.14.0 / npm 10.9.2、TypeScript 5.9、Vite 6.3.5、React 19.1、Playwright 1.65.1 + Chromium 1255（本机缓存）。
- 运行时约束按任务环境使用 `/opt/node-22/bin/node`；pip/数据库/Redis 等本项目均不需要（纯前端 + 浏览器存储）。
