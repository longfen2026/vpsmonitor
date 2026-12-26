# vpsmonitor

VPS 库存监控：按设定间隔轮询商品页，**选中的套餐库存 > 0 立即推送 Telegram**，自带轻量看板，以 Docker 容器运行。

- 配置驱动：站点、选择器、间隔都写在一份 YAML 里，保存后自动热重载
- 首次运行向导：第一次打开看板时设置访问令牌，再导入 `config.yaml`，设置持久化保存
- 在看板上挑套餐：按厂商分区列出两家商店的全部商品，勾选哪些要盯；**默认都不监控**，没有勾选任何套餐的数据源会暂停轮询，不浪费请求
- 状态入库（SQLite）：勾选和监控状态在容器重启后保留，不会重复通知，持续有货按间隔再提醒
- 异常可见：页面改版、被拦截、解析不到商品都会在看板和日志里报「异常」，不会误报成有货
- 镜像无原生依赖，`npm ci` 即可构建

默认配置已内置 **PoloCloud**（全部 27 个分组）和 **VPS.SOY**（全部 7 个商品组），共 202 个套餐。其中 PoloCloud 有 13 个分组目前没开库存控制、页面没有库存数字，在自己的分组配置里写了 `interval: 5m`；其余分组都跟随 `global.interval`（默认每分钟一次）。

## 快速开始（Docker）

镜像 `ghcr.io/longfen2026/vpsmonitor` 支持 `linux/amd64` 和 `linux/arm64`，由 GitHub Actions 自动构建（`.github/workflows/dockerbuild.yaml`）。**只映射端口就能跑**，其余全用镜像自带的默认值：

```bash
docker run -d --name vpsmonitor -p 8080:8080 -v vpsmonitor-data:/data ghcr.io/longfen2026/vpsmonitor:latest
```

打开 `http://<服务器IP>:8080`：第一次打开会进入初始化向导——先设置访问令牌（持久化在状态库里），再导入 `config.yaml`（可在页面里粘贴、选本地文件，或直接用镜像里现有的一份），完成后进入看板。看板按厂商分区 → 分组 → 套餐排列，勾选套餐左侧的方框（或点分组、厂商右侧的「全部监控」），选中的套餐有货时才会推送通知。

- 工具栏的「通知设置」可以填写 Telegram 账号、发测试通知，保存后立即生效，不用改文件
- 工具栏的「配置」可以直接编辑 `config.yaml`，校验通过后保存并立即刷新运行时配置

用 Docker Compose（克隆本仓库后）：

```bash
docker compose up -d      # 自动拉取上面的镜像；想从源码构建就加 --build
```

不需要另建 `.env`：访问令牌和 Telegram 都在第一次打开看板时（以及工具栏的「通知设置」里）填写。

镜像第一次发布后默认是私有的：拉取前先到 GitHub 的 Packages 页面把这个镜像改成 Public，或者用带 `read:packages` 权限的 token 执行 `docker login ghcr.io`。

### 镜像自带的默认值

| 项 | 默认值 | 怎么改 |
| --- | --- | --- |
| 配置 | 镜像内置的 `config/config.yaml`（就是本仓库这份） | 映射自己的配置文件，见下一节 |
| 状态库 | `/data`，勾选、监控状态、事件都在这里 | 挂一个卷到 `/data`。不挂也能跑，但状态存在匿名卷里，容器删除后就没了 |
| 时区 | `Asia/Shanghai` | `-e TZ=America/New_York`；Compose 里改 `environment.TZ`，或 `TZ=America/New_York docker compose up -d` |
| 看板端口 | 容器内 `8080` | 只改宿主机端口：`-p 9080:8080`，Compose 里设 `VPSMONITOR_PORT=9080`。改容器内端口要改配置的 `web.port` |
| 通知渠道 | 未配置，只记录到看板和事件流 | 看板「通知设置」里填写（Telegram 账号、代理等），保存后立即生效 |
| 看板令牌 | 首次打开看板时设置 | 首次打开的向导会要求设置，存进状态库即时生效 |

### 使用自己的配置文件

把配置映射进容器，会盖掉镜像内置的那份，保存后自动热重载：

```bash
# 推荐：映射整个目录（宿主机目录里要有 config.yaml），编辑器怎么保存都能热重载
-v ./config:/app/config

# 或者只映射一个文件
-v ./my-config.yaml:/app/config/config.yaml
```

容器以 uid 1000（`node`）运行，映射目录里的 `config.yaml` 需要对该 uid 可写，否则看板里保存配置会提示「配置文件不可写」。不要加 `:ro`，只读挂载后向导和配置编辑器无法导入或保存。也可以用环境变量 `VPSMONITOR_CONFIG` 把配置指到别的路径。不要把一个空目录映射到 `/app/config`，那会把内置配置盖掉。

### 首次运行向导

第一次打开看板（状态库里还没有初始化记录，且配置的 `web.token` 为空）会依次要求：

1. **设置访问令牌**：至少 4 位、不含空白字符。状态库里只存加盐哈希，明文保存在浏览器本地；之后 `/api/*` 都需要它。已经设置过的（看板或 `config.yaml` 的 `web.token`）不能重复设置。
2. **导入 `config.yaml`**：可以直接用镜像里现有的那份，也可以粘贴内容或从本地选文件。内容会先校验，通过后写回 `config.yaml` 并立即生效，这时初始化才算完成。

`config.yaml` 里已经写了 `web.token` 的既有部署（手工改配置）视为已初始化，不会进入向导。

| 路径（Compose） | 说明 |
| --- | --- |
| `docker-compose.yml` | 默认只有端口映射和状态卷；可选的配置挂载写在注释里，要用时取消注释 |
| 具名卷 `vpsmonitor-data` | 状态库，挂在 `/data`；看板里设置的令牌和 Telegram 也存在这里 |

### 拿到 Telegram token 和 chat_id

1. 在 Telegram 找 **@BotFather**，发送 `/newbot`，得到 `bot_token`。
2. `chat_id`：私聊机器人 **@userinfobot** 直接查看；发到群组则先把机器人拉进群，打开 `https://api.telegram.org/bot<token>/getUpdates`，取里面的 `chat.id`（负数）。
3. 把这两项填进看板工具栏的「通知设置」，点「发送测试」验证。设置存在状态库里，重启不丢，也不会改你的 `config.yaml`；两项都留空表示在看板里关闭 Telegram（即使配置里还有旧值）。
4. 国内机器访问不了 Telegram 时，在同一面板的「HTTP 代理」里填 `http://host:port`。

看板里设置的 Telegram 存在状态库，优先于 `config.yaml` 的 `notifications.telegram`（想写死在配置里也行，但不要在文件里放密钥）。命令行验证链路：

```bash
docker compose exec vpsmonitor node dist/cli.js notify test
```

### 确认能抓到库存

```bash
docker compose exec vpsmonitor node dist/cli.js check            # 全部数据源
docker compose exec vpsmonitor node dist/cli.js check --source vpssoy-sz-hk-ix
```

输出类似：

```
✓ PoloCloud · 香港Lite建站VPS  4 项 · 8864ms
    有货  HKLWEB-2048M                  库存 2                  ¥39.99 CNY
    缺货  HKLWEB-1024M                  库存 0                  ¥29.99 CNY
✗ VPS.SOY · 英国 Global  失败: HTTP 403
```

## 不用 Docker 运行

需要 Node.js ≥ 24：

```bash
npm install
npm run build
npm start            # = node dist/cli.js run
```

## 它是怎么判断的

一次检查会从页面解析出若干「监控项」，每个监控项按下面的顺序取库存：

1. `quantity` 正则抓到数字 → **≥ `min_stock` 算有货**（负数算缺货，VPS.SOY 的「库存： -3」就是缺货）；
2. 没有数字：命中 `out_of_stock_selector` 或 `out_of_stock` 文案 → 缺货；命中 `in_stock` 文案 → 有货（数量未知）；
3. 都没有 → **未知**，只显示不通知。PoloCloud 没开库存控制的套餐就是这种。

页面上的所有套餐都会入库并显示在看板上，但只有**选中监控**的套餐才会产生补货 / 售罄事件和通知；没选中的只更新库存，供你挑选。

**只监控选中的**：一个数据源下没有任何选中监控的套餐时，调度器不再抓它（看板上标注「已暂停轮询」，状态灯变灰），也就不会因为页面改版被误报成异常。两个例外：刚加入的、还从没抓到过套餐的数据源会照常抓一次，否则你没有可勾选的套餐；点「立即检查」或勾选套餐时也会立刻抓一次。

整次检查在下面情况记为**异常**，不会当成「缺货」或「有货」：请求失败 / 非 2xx、页面没出现 `expect` 文案、一个监控项都解析不出来。

| 事件 | 触发 | 默认是否通知 |
| --- | --- | --- |
| 补货 | 选中的套餐从缺货 → 有货；被预选的套餐第一次出现就有货时标题为「当前有货」 | 是（`on_start`、`renotify_after` 可调） |
| 售罄 | 选中的套餐从有货 → 缺货，或在售套餐从页面上消失 | 否（`on_sold_out`） |
| 监控异常 | 同一数据源连续失败 `error_after` 次 | 是，恢复前只发一次 |
| 已恢复 | 异常后再次检查成功 | 是 |
| 开始 / 取消监控 | 在看板上勾选、取消勾选 | 否，只记入动态 |

去重规则：状态存在 SQLite 里，重启不重发；持续有货每 `renotify_after` 提醒一次；同一数据源同一轮的多个补货合并成一条消息；通知发送失败会在下一轮自动补发。轮询带 ±5% 抖动，同一站点的请求至少间隔 `host_gap`，连续失败时间隔翻倍（上限 10 分钟）。

## 配置

`config/config.yaml`，完整默认值见文件内注释。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `global.interval` | `60s` | 默认轮询间隔，没写 `interval` 的数据源都用它；保存后立即生效，下一轮按新间隔重新排定，不用重启。数据源可以用自己的 `interval` 覆盖（看板上会标出「每 N 一次」）；不能小于 `min_interval`（`10s`） |
| `global.timeout` | `30s` | 单次请求超时。国内访问 PoloCloud 单次要 5~10 秒，别设太短 |
| `global.concurrency` | `3` | 同时进行的抓取数上限 |
| `global.host_gap` | `2s` | 同一站点两次请求的最小间隔 |
| `global.on_start` | `notify` | 被 `watch` 预选的套餐第一次出现就有货时是否通知（`silent` 只记录基线） |
| `global.state_dir` | `./data` | 状态库目录。配置里没写这一项时用环境变量 `VPSMONITOR_STATE_DIR`（镜像里设成了 `/data`） |
| `notify.min_stock` | `1` | 库存数达到多少算有货 |
| `notify.renotify_after` | `30m` | 持续有货时的重复提醒间隔，`0` 关闭 |
| `notify.on_sold_out` | `false` | 售罄是否通知 |
| `notify.on_error` / `error_after` | `true` / `3` | 连续失败几次告警 |
| `notifications.telegram` | 未配置 | `bot_token` `chat_id` `proxy`；一般不写在这里，去工具栏「通知设置」里填（存状态库，优先于本文件）。两个都留空即不启用 |
| `notifications.webhook[]` | 无 | 通用 JSON POST，见下 |
| `web.*` | `0.0.0.0:8080` | 看板；`token` 留空则在首次打开时由向导设置。改端口或 `token` 需重启（向导设置的令牌即时生效） |

时间可以写 `30s` / `5m` / `1h` / `500ms`，纯数字按秒计。字符串里的 `${VAR}` 会从容器的环境变量读取，`${VAR:-默认值}` 在变量未设置或为空时用默认值（密钥不要靠它注入，放看板里设置）。**正则请用单引号**（`'(\d+)\s*可用'`），双引号里的反斜杠需要转义。

### 取值规则（`type: html`）

| 字段 | 写法 | 说明 |
| --- | --- | --- |
| `items.selector` | CSS 选择器 | 匹配每一个套餐卡片 |
| `items.name` / `id` / `price` / `url` | `选择器` 取文本；`选择器@属性` 取属性；`@属性` 取卡片自身属性 | `id` 缺省用名称 |
| `items.quantity` | 正则 | 对卡片文本匹配，第一个捕获组作为库存数字 |
| `items.out_of_stock_selector` | CSS 选择器 | 卡片内命中即缺货 |
| `items.out_of_stock` / `in_stock` | 正则 | 缺货 / 有货文案 |
| `expect` | 正则 | 健全性检查：整页文本（含 `<title>`）必须命中 |
| `vendor` | 字符串 | 厂商名，看板按它分区。不写则取 `name` 里「厂商 · 分组」的厂商部分 |
| `watch` | 正则数组 | 预选：第一次发现「id 名称」匹配的套餐时自动设为监控，之后以看板勾选为准。不开看板时靠它指定监控哪些套餐；没配 `watch` 又没在看板勾选的源，抓到首轮套餐后暂停轮询 |
| `headers` / `method` / `body` / `proxy` | | 需要请求头、POST 或代理的站点 |

### 新增一个监控站点

1. **探页面**。把库存文案找出来，顺便得到疑似卡片容器：

   ```bash
   docker compose exec vpsmonitor node dist/cli.js probe 'https://example.com/store' --match '库存|有货|缺货'
   ```

   输出每个命中所在的元素路径（由内到外），以及推断出的卡片容器和它内部的库存元素路径：

   ```
     div.package-qty > div.package-footer.package-side.package-side-right > div.package#product591
         "0 可用"
   疑似监控项容器（items.selector 从这里选；缩进行是它内部的库存元素路径）:
     div.main-grid > div.main-content > div.section.products > div.row.row-eq-height.row-eq-height-sm   （4 张）
         div.col > div.package#product591 > div.package-footer.package-side.package-side-right > div.package-qty
   ```

   读法：容器下每张卡片是 `div.package#product<编号>`，库存数字在它里面的 `div.package-qty`。于是 `items.selector` 可以写 `div.package[id^='product']`。

2. **写数据源**。在 `sources` 下加一段，保存后自动生效：

   ```yaml
   - id: example-vps
     name: 示例商店 · 香港 VPS
     vendor: 示例商店        # 看板分区用的厂商名；name 已是「厂商 · 分组」写法时可省略
     type: html
     url: https://example.com/store
     expect: '示例商店'
     interval: 30s
     items:
       selector: div.card.cartitem
       name: h4
       quantity: '库存[:：]\s*(-?\d+)'
       price: div.text-right
   ```

3. **验证**：`check --source example-vps`，能列出套餐和库存数字就完成了。
4. **选套餐**：看板上刷新出这个分组后，勾选要盯的套餐。新发现的套餐默认都不监控。

### JSON 接口（`type: json`）

`items.list` 用 JSONPath 选出套餐数组，其余字段相对每一项求值。以搬瓦工官方目录为例（接口字段经核实，未纳入默认监控）：

```yaml
- id: bandwagonhost
  name: 搬瓦工
  type: json
  url: https://bwh81.net/order/catalog.json
  interval: 30s
  items:
    list: '$.offers[*]'
    id: '$.product_id'
    name: '$.name'
    available: '$.available'      # 布尔值；有数字库存的站点改用 quantity: '$.stock'
    url: '$.cart_url'
```

### 通用 Webhook

默认 POST 一段 JSON：`{ title, text, lines, url, timestamp }`。用 `body` 模板可以改成对方要的格式，`{{title}} {{text}} {{url}} {{timestamp}} {{lines}}` 会被替换成 JSON 编码后的值：

```yaml
notifications:
  webhook:
    - name: feishu
      url: https://open.feishu.cn/open-apis/bot/v2/hook/xxxx
      body: '{"msg_type":"text","content":{"text":{{text}}}}'
```

## 看板与接口

看板按**厂商 → 分组 → 套餐**三级组织：顶部是监控中 / 有货 / 缺货 / 异常计数；每个厂商一个区块，下面是它的商品分组；右侧是事件流。全部通过 SSE 实时刷新。

- **选择监控**：每个套餐左侧有勾选框，分组和厂商右侧有「全部监控 / 取消」。勾选结果存在状态库里，重启不丢；没有任何套餐被选中时，看板顶部会提示。
- **默认不监控**：新发现的套餐只是列出来。选中时已经有货的不会立刻通知，等它缺货后再补货才提醒。
- **暂停轮询**：一个分组里没有选中任何套餐时，它对应的数据源停止抓取，分组标题旁显示「已暂停」，状态灯变灰；勾选套餐会立即抓一次并恢复轮询。
- **折叠**：有监控项、有现货或出错的分组默认展开，其余折叠成一行（显示套餐数和监控数），点一下展开。
- **筛选与搜索**：`监控中` / `有货` / `异常` 三个页签，搜索框匹配套餐、分组和厂商。
- 分组上的「立即检查」可以跳过等待马上查一次。
- 工具栏「通知设置」：修改 Telegram 账号 / 代理 / API 地址、查看 config 里的 webhook，可发送测试（按表单里当前内容试发，不落库）；保存后立即重建通知渠道。
- 工具栏「配置」：直接编辑 `config.yaml`，保存前先校验，通过后原子写回并立即刷新运行时配置；写入失败（只读挂载、权限不足）会给出可读原因。

首次在向导里设置的令牌存在状态库（加盐哈希），`/api/*` 需要以下任一方式携带：`Authorization: Bearer <token>`、`?token=`、Cookie `vpsmonitor_token`。浏览器在设置令牌后会自己记住，也可访问 `http://host:8080/?token=<token>` 一次。

| 接口 | 说明 |
| --- | --- |
| `GET /healthz` | 健康检查，不需要令牌 |
| `GET /api/setup/status` | 初始化进度：`{ tokenSource, authRequired, initialized }`，不需要令牌 |
| `POST /api/setup/token` | 首次设置访问令牌：`{ "token": "..." }`，返回 `{ token, status }`；已设置过返回 400，不支持时返回 409 |
| `GET /api/config` | 读取 `config.yaml`：`{ path, text }` |
| `PUT /api/config` | 校验并保存配置：`{ "text": "..." }`，成功返回 `{ ok, path, status }`；校验失败 400，写入失败 500 |
| `GET /api/settings/notifications` | 当前通知设置：`{ telegram, source, webhooks }` |
| `PUT /api/settings/notifications` | 保存 Telegram 设置（`bot_token` / `chat_id` / `proxy` / `api_root`），立即生效 |
| `GET /api/status` | 全量状态快照：数据源（含 `vendor`、各状态计数）、套餐（含 `monitored`）、汇总 |
| `GET /api/events?since=<id>` | SSE：先补发 `id` 之后的事件，再实时推送 |
| `POST /api/items/monitor` | 选中 / 取消监控：`{ "keys": ["数据源id::套餐id"], "monitored": true }`，返回 `{ "updated": n }` |
| `POST /api/sources/:id/check` | 立即检查，检查中返回 409 |
| `POST /api/notify/test` | 发送测试通知；请求体可带 Telegram 草稿字段按草稿试发 |

## CLI

| 命令 | 说明 |
| --- | --- |
| `run` | 启动监控（默认命令） |
| `check [--source ID] [--json]` | 立即检查一轮并打印；不改状态、不发通知 |
| `probe <URL> [--match 正则] [--selector CSS] [--header "K: V"]` | 探页面，帮助定位选择器 |
| `notify test` | 发送测试通知 |
| `validate` | 校验配置并打印摘要 |

通用选项 `--config <路径>`，默认读 `config/config.yaml`（或环境变量 `VPSMONITOR_CONFIG`）。

## 常见问题

**收不到通知**　先确认两件事：看板顶部「监控中」不为 0（默认什么都不监控，要先勾选），再在「通知设置」里点「发送测试」（或跑 `notify test`）。`Telegram 401: Unauthorized` 是 token 错；`chat not found` 是 chat_id 错或机器人不在群里；连不上就填 HTTP 代理。通知失败会记在事件流里（「通知未送达」），下一轮自动补发。看板里设置过的 Telegram 会覆盖 `config.yaml` 里的旧值；两项都留空则是在看板里关闭它。

**忘了访问令牌**　令牌只存加盐哈希，找不回来。如果配置里没写 `web.token`，可以停掉容器，删除状态库 `vpsmonitor.db` 里的 `app_meta` 表中 `key='web_token_hash'` 的那一行（或用 sqlite 执行 `DELETE FROM app_meta WHERE key='web_token_hash'`），重启后重新进入向导设置；也可以用 `sqlite3` 直接改。初始化标记 `key='initialized'` 同理。

**勾选时有货的套餐没收到通知**　这是有意的：你刚在看板上看到它有货。它缺货之后再补货时才会提醒。

**套餐显示「未知」**　页面上没有库存数字，也没有配置缺货 / 有货文案。PoloCloud 未开库存控制的分组就是这样，这类套餐随时可买。可以勾选，但要等站方开始限量（页面出现库存数字或下架）后才会有动静。

**一直显示「异常」**　看分组上的错误原因：`HTTP 403` 多半是服务器 IP 被站点拦截，可以给该数据源加 `headers`（如 `Referer`）或 `proxy`；`未出现 expect 文案` / `没有匹配到任何监控项` 说明页面改版了，用 `probe` 重新定位选择器。

**不开看板时怎么指定监控哪些套餐**　`web.enabled: false` 就没有地方勾选，给数据源加 `watch` 正则数组，匹配的套餐第一次出现时自动设为监控；也可以直接调 `POST /api/items/monitor`。

**改了 `web.port` 或 `web.token`**　需要重启容器；映射端口和健康检查地址要一起改，见 `docker-compose.yml` 里的注释。看板里通过向导设置的令牌即时生效，不需要重启。

**看板里保存配置失败**　提示「配置文件不可写」：容器以 uid 1000 运行，映射的 `config.yaml` 要对它可写，且不要以 `:ro` 只读挂载。提示「配置校验失败」：按报错修改 YAML 内容。

**想用宿主机目录存状态**　镜像以非 root（uid 1000）运行，绑定目录要先 `chown 1000:1000`，否则用默认的具名卷即可。

**关闭看板**　`web.enabled: false` 后没有 `/healthz`，需要在 `docker-compose.yml` 里把 `healthcheck` 去掉。

## 已知限制

- 只支持服务端渲染的页面和 JSON 接口；需要无头浏览器（JS 渲染、Cloudflare 挑战）的站点暂不支持，也不做验证码破解。
- 只读公开页面、不做自动下单。
- SIGTERM 优雅退出只在 Linux 容器内验证路径上，Windows 本机无法模拟该信号。

## 开发

```
src/
  cli.ts  app.ts  log.ts
  config/        schema.ts（Zod 校验 + 默认值）  loader.ts（YAML、${ENV}、热重载、写回）
  core/          http.ts  store.ts（node:sqlite）  engine.ts（状态机）  scheduler.ts
  core/checkers/ html.ts  json.ts
  notify/        telegram.ts  webhook.ts  service.ts（重试、限速）  settings.ts（看板通知设置）
  web/           server.ts（Fastify、SSE、鉴权）  auth.ts（令牌哈希）
ui/              看板页面（原生 TS + CSS，esbuild 打包到 dist/ui）
tests/           node:test；fixtures/ 是两家站点的真实页面样本
scripts/         build-ui.mjs  capture-fixtures.mjs  healthcheck.mjs  smoke-test.sh（CI 里跑镜像冒烟测试）
```

```bash
npm run typecheck      # 服务端 + 测试 + 前端
npm test               # 65 个用例，不访问网络
npm run dev            # 直接跑 TypeScript 源码
node dist/cli.js check # 实跑所有数据源
node scripts/capture-fixtures.mjs   # 站点改版后重新抓取测试样本
```

Node 24 可直接运行 `.ts`，所以开发态不需要构建；发布镜像时用 `tsc` 编译。源码里只用可擦除的 TypeScript 语法（没有 `enum`、参数属性等）。
