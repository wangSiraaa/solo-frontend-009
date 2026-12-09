# 公益班车预约看板 · 交付说明

一套前端交付产出两个部署，共用同一套乘客业务源码：

| 部署 | 作用 | 监听 | 入口 |
|---|---|---|---|
| 乘客部署 | 站点选择、余位、确认预约、查看回执/回查 | `PUBLIC_PORT`（默认 8080） | `/` 与 `/shuttle/`（根与前缀都可用） |
| 内部部署 | 值班员故障定位、受理核对、接班续办（本地入口） | `INTERNAL_PORT`（默认 8090） | `/ops/` |

两个部署都通过同一份构建产物对外，冷启动脚本正文均 **≤ 180 KiB**（实测公开 ~7.7 KiB、内部 ~6.0 KiB）。

## 快速开始

```bash
bash verify/setup.sh      # 安装依赖 + Chromium + 沙箱所需系统库（无需 root）
node build.mjs            # 构建两套部署（真实打包 + 内部专用 source map）
node server/start.mjs     # 启动两个监听器
node verify/e2e.mjs       # 真实浏览器端到端验证，输出 reports/verification-report.json
```

构建产物：

- `dist/index.html`, `dist/assets/app.<buildId>.js` … 乘客部署（公开发布）
- `dist-ops/index.html`, `dist-ops/assets/ops.<buildId>.js` … 内部部署
- `internal/maps/*.map` … **仅内部**保存的 source map（含 `sourcesContent`），任何部署都不对外提供

## 需求如何落地

### 乘客业务

- 站点列表 + 余位（`GET /api/stations`）、确认预约（`POST /api/reservations`）、查看回执 / 回查（`GET /api/reservations/:id` 与页面“查看回执/回查预约”）。
- 两类故障仍给出可用业务说明：
  1. **停运站点** → 状态“未受理”，文案说明停运、不占余位、可返回站点列表。
  2. **确认后回执保存失败** → 状态“已受理”，文案给出预约编号并提示值班员可核对；不展示回执。
- 重复确认用幂等键（`idempotencyKey`）保证 **不会产生两份预约**（`duplicate:true`）。
- 两类故障均提供“返回站点列表”按钮，返回后 idempotency 键刷新。
- 根路径与前缀路径（`/shuttle/`）都能完成预约与回查：`<base href>` 按实际挂载目录重写，API 前缀从 base 推导。

### 公开保密

- 公开脚本不含 `sourceMappingURL`；source map **不通过任何部署提供**（404）。
- 公开错误页为通用文案，不含堆栈、路径、内部标识。
- 公开响应（站点、预约、故障回执）不含 source / map / internal / buildId 等定位资料；故障上报回执固定为 `{"ok":true}`。
- 内部 `/ops/api/*`、`/internal/faults.jsonl` 在公共监听器上一律 404。

### 内部定位（值班员）

- 浏览器在两类故障发生时，从真实的 `Error` 堆栈取得公开产物坐标（`asset` 基名、`line`、`column`、`buildId`），上报到 `/api/browser-faults`（仅确认、不回显）。
- 内部 `POST /ops/api/locate` 用 **仅内部保存的 source map** 把公开产物坐标解析回原始业务位置。两类故障来自**同一业务位置**（`src/passenger/app.js` 的 `surfaceReservationOutcome`），实测均解析到同一行（见报告）。
- 产物身份必须匹配当前构建的 `asset + buildId`；被替换 buildId 的记录会被判 `UNKNOWN_ARTIFACT` 拒绝，而同一批次中的其他记录照常定位。
- 定位结果附带该笔预约的受理状态（`ACCEPTED/REJECTED` + reason），用于核对。

### 接班续办（本地入口）

- 值班员对“已受理但丢失回执”的预约生成**最小交接回执**：`issueHandoff` 产出签名令牌，载荷仅含 `{v,r,s,n}`（品种/预约号/站点/一次性 nonce），不含源码或定位资料。
- 接班员在内部入口冷打开 `?handoff=<token>&station=<站点>`（或粘贴令牌）即自动核验，命中**限定的一笔预约**并展示受理状态；冷打开到结果可见实测 ~20–30 ms。
- 续办（补发乘客回执）**只成功一次**：令牌 nonce 一次性、预约 `reissued` 标记一次性。
  - 两个浏览器窗口同时申请续办 → **仅一次成功**，且可公开回查到该笔实际补发的回执。
  - 站点不符（`STATION_MISMATCH`）、回执被改动（`TAMPERED`）、预约未受理（`NOT_ACCEPTED`）均不得补发。
  - 站点不符不会消耗令牌：用正确站点仍可继续核验。

### 事件身份与合成样例

- 故障记录以 `eventId` 去重：同一事件迟到副本只计一次。
- 同一业务位置的两笔不同预约各自可独立定位、独立核对（保留各自 `reservationId`）。
- 正常预约（已受理且有回执）与未受理的拒绝记录**不进入待续办列表**。
- `fixtures/sample-events.json`：100 条合成事件，公开分享总大小实测约 **25.7 KiB ≤ 64 KiB**。

## 实测指标（最近一次 `node verify/e2e.mjs`）

见 `reports/verification-report.json`。主要项：

| 指标 | 值 |
|---|---|
| 校验项 | 82/82 通过 |
| 公开冷脚本 | ~7.7 KiB（≤ 180 KiB） |
| 内部冷脚本 | ~6.0 KiB（≤ 180 KiB） |
| 100 事件分享样例 | ~25.7 KiB（≤ 64 KiB） |
| 接班员冷打开→核验可见 | ~20–30 ms（`/ops/` 与 `/?handoff=` 两种入口） |
| 同一批业务定位读取内部材料 | ~18 KiB（source map 字节，冷读；热读 0） |

## 目录

```
src/passenger/   乘客业务源码（两类故障同源在于 surfaceReservationOutcome）
src/ops/         内部值班台源码
server/          store / handoff / resolve / server / start
build.mjs        esbuild 真实打包，source map 仅落 internal/maps
verify/          e2e.mjs（真实浏览器）、fixtures.mjs、setup.sh
internal/maps/   仅内部 source map（不入库、不对外）
fixtures/        100 事件合成样例
dist/ dist-ops/  两套公开产物
```

> 注：`.syslibs/`、`internal/maps/`、`internal/*.jsonl`、`internal/controls.json` 为本机/内部材料，已在 `.gitignore` 中排除；`node build.mjs` 会重新生成 source map。
