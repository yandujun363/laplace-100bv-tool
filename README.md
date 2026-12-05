# 100B VTubers 辅助工具

## 目录

```
README.md                 本文
giftcode.py               礼物码编解码 + 卡片确定性生成 + 稀有度查找
realcard_code.py          真卡礼物码生成器（uid == B 站 mid）
100bv-toolkit.user.js     油猴面板：礼物码 / B 站造卡 / 图鉴删除 / 一键操作
```

## 用法

```bash
python3 giftcode.py decode V1._5jin2JfdgHvsIz2xTwdPA.1y8lmx2
python3 giftcode.py encode-fake 3669682847 7 0 97
python3 giftcode.py profile 3669682847 7
python3 giftcode.py find UR 5          # 也支持 UC/SP/SSP 等新档

python3 realcard_code.py 11073         # 真卡码，uid 就是 B 站 mid
```

## 安装油猴脚本

1. 浏览器先装一个用户脚本管理器：[Tampermonkey](https://www.tampermonkey.net/)（Chrome / Edge / Firefox / Safari 均可），
   或在 Firefox / Chrome 用 [Violentmonkey](https://violentmonkey.github.io/)。
2. 打开安装链接，脚本管理器会弹出安装页，点「安装」：

   https://raw.githubusercontent.com/yandujun363/laplace-100bv-tool/main/100bv-toolkit.user.js

   也可以直接打开仓库里的 [100bv-toolkit.user.js](100bv-toolkit.user.js) 文件，点右上角 `Raw` 再安装。
3. 打开 `https://laplace.live/100bv`，右下角出现礼物按钮即安装成功。

脚本头部已写好 `@updateURL` / `@downloadURL`，之后仓库里发布的更高版本会被脚本管理器自动检查更新
（需在管理器的「自动检查更新」里允许外部脚本更新）。仓库地址：
https://github.com/yandujun363/laplace-100bv-tool

## 面板功能

**礼物码**
- 真卡码：按 B 站 mid 生成（uid 就是 mid），可一次多个。
- 假卡码：id + 月份（+变体 / 目标），带粉丝 / 稀有度预览，8 个「随机某档」快捷按钮。
  月份超过生涯月数（1..132）的卡会被游戏丢掉，面板会提前标红。

**从 B 站造真卡（写入图鉴）**
走 `/x/web-interface/card` + `getRoomInfoOld` + `guardTab/topListNew`（都不需要 Cookie），
按 `b<uid>` 去重后只追加 `collection`。

**图鉴删除**
按 `collection` 展示（可搜昵称 / uid / id / 稀有度），点击「删除」后二次确认，
只移除该卡并同步清掉 `favorites` 里的同一个 key，不动库存和其它存档字段。

**一键操作**（v1.3.0 新增）
- **连开全部包**：把仓库里所有卡包一次开完。抽卡走游戏原本的权重（等级权重 / 包货架 /
  UR 保底 / 普包 R·SR 递减），真卡包从线上主播名单里取卡，普通包用确定性生成器造一张；
  每 20 包落一次档，进度实时显示。800 包上限，一次约 0.5 秒。
- **删除全部虚构主播**：一键清掉图鉴里所有 `kind=fake` 的卡（真卡不动），并同步 `favorites`。
- **重置市场 CD**：清空 15 分钟一轮的市场 6 格（`market.slot/offers/claimed`），
  并把免费 5 连包冷却（`market.basicAt`）清零；`goldClaims`（金包等级门槛）不动。
- **恢复上次备份**：见下。

**其它**
- 重置今日兑换（只改 `giftDay/giftCount`）。
- 状态栏：兑换次数、仓库卡包、市场轮换 / 免费包倒计时、图鉴真卡 / 虚构数量。

## 存档安全

- 所有写档都是「读当前档 → 改字段 → 整包校验 → 写回 → 派发 `StorageEvent`」，
  游戏侧监听了 `storage`，写完整页不用刷新。
- 每次写档前会把上一份存档留到 `localStorage["laplace:100bv:v1.bak"]`（只留最近一份），
  写坏了点「恢复上次备份」即可回滚。
- 写入前会做结构校验（`v===1`、数值区间、包 id 合法、`pending` 形状等）；
  连开时对每张新生成的卡再单独校验，任何一步不过就中止、不写盘。

## 2026-12 版本变化（对脚本的影响）

游戏从 Astro 换成 Next.js/turbopack，bundle 全量换名，脚本里对应更新为：

- 存档结构：新增 `haptics`、`effects` 多一个 `"off"`；`market`/`drama`/`pity` 字段没变。
- 卡面 schema：真卡是 `strictObject`（`kind/uid/name/face/followers/guards/videos/group/room/tier`
  十个字段，多一个都会被丢），假卡仍是 `kind/id/month/nameVariant/milestone`；
  真卡 `tier` 现在按 **粉丝 + 1000 × 大航海数** 重算（`SEC` 仍只属于特殊 uid）。
- 稀有度、排名/生涯/粉丝生成器、礼物码编码、卡包权重公式：**完全没变**，
  本次都用线上 bundle 逐函数对比过（见 `extracts/`）。
- 市场：15 分钟一轮（`slot = floor(now/9e5)`），免费 5 连包 CD 5 分钟（`3e5`），
  金包按 `(goldClaims+1)*10` 级解锁。

## 关于 RNG

开包用的是浏览器 `Math.random`，没有种子也没有加密随机源，**无法预测**下一包；
`Math.random` 可以在开包瞬间被临时替换，但权重、选 id、选月份共用同一个 RNG，
硬塞常数很容易让生成器抛 `RangeError` 后退回低档，没有稳定可用的 RNG 玩法。
想指定卡面，直接用造卡写入图鉴，或在图鉴里删除不要的卡。
「连开全部包」用的是游戏权重 + 确定性生成器，属于“补开”而不是预测；卡面依旧由 id 决定。
