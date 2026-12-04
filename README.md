# laplace.live /100bv 静态分析资产

针对 2026-12 游戏更新重新提取的前端代码，以及礼物码 / 造卡工具。

## 目录

```
README.md                 本文
giftcode.py               礼物码编解码 + 卡片确定性生成 + 稀有度查找
realcard_code.py          真卡礼物码生成器（uid == B 站 mid）
100bv-toolkit.user.js     油猴面板：礼物码 / B 站造卡 / 重置兑换 / 卡包透视
bundles/                  本次构建的游戏 chunk 原文
  chunk_166e2itcmc_t-.js    存档、开包、礼物码兑换
  chunk_2s4jdc1nsotq6.js    卡片生成、稀有度、卡包池、市场
extracts/                 上述 chunk 的关键片段（带字节区间）
vtuber-roster.json        游戏名单快照（2026-12-02，未随本次更新刷新）
```

## 2026-12 更新要点

1. **稀有度从 5 档变 9 档**  
   `N < UC < R < SR < SSR < UR < SP < SSP < SEC`，阈值分别为
   `0 / 100 / 1e3 / 1e4 / 1e5 / 5e5 / 1e6 / 2e6` 粉丝。  
   UR 的起点从 `1e6` 下调到 `5e5`；`SEC` 不是粉丝档，只属于特殊卡
   `ハイルラプラス`（uid `0xC691A00E00A17`）。
2. **排名区间改为由粉丝阈值反推**  
   前端不再写死 `lZ`，而是 `sP` 用 `sj(fans)` 二分求排名边界。等价区间：
   `N 4612953354..1e11`、`UC 1000000001..4612953353`、`R 10000001..1e9`、
   `SR 100001..1e7`、`SSR 4001..1e5`、`UR 1001..4000`、`SP 70..1000`、`SSP 1..69`。
3. **等级曲线换成 9 档权重**，100 级后按新渐近值外推；UR 保底改成
   `urMisses/500` 把低档权重搬给 UR。
4. **存档新增字段** `effects`（`auto/full/lite`）与 `tilt`；`giftCount` 仍是 `0..3`，
   `collection` 里真卡的 `tier` 会被前端按 `followers` 重算。
5. **礼物码格式完全没变**：`V1.<base64url(XOR(payload))>.<FNV-1a base36>`，
   真卡 `b.<base36(uid)>`、假卡 `f.<id>.<month>.<nameVariant>.<milestone>`。
   假卡 `nameVariant` 上限从 4160 变为 4109。

## 造真卡：无需 Cookie 的 B 站接口

| 用途 | 接口 |
| --- | --- |
| 昵称 / 头像 / 粉丝 / 投稿数 | `https://api.bilibili.com/x/web-interface/card?mid=<mid>` |
| mid -> 直播间号 | `https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=<mid>` |
| 大航海人数 | `https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topListNew?ruid=<mid>&roomid=<room>&page=1&page_size=10` |

油猴脚本用 `GM_xmlhttpRequest` 跨域请求这三个接口，拼出真卡对象后直接追加到
`localStorage["laplace:100bv:v1"].collection`。**企划（group）B 站拿不到**，面板里
留空或手填，空串即个人势。写入只追加、按 `b<uid>` 去重，不动其它存档字段。

## 用法

```bash
python3 giftcode.py decode V1._5jin2JfdgHvsIz2xTwdPA.1y8lmx2
python3 giftcode.py encode-fake 3669682847 7 0 97
python3 giftcode.py profile 3669682847 7
python3 giftcode.py find UR 5          # 也支持 UC/SP/SSP 等新档

python3 realcard_code.py 11073         # 真卡码，uid 就是 B 站 mid
```

油猴脚本：打开 `https://laplace.live/100bv`，右下角礼物按钮。面板包含
「真卡码 / 假卡码 / 从 B 站造真卡 / 当前卡包透视 / 重置今日兑换」。

## 关于 RNG

开包用的是浏览器 `Math.random`，没有种子也没有加密随机源，因此**无法预测**下一包；
`Math.random` 可以在开包瞬间被临时替换来影响结果，但权重计算、选 id、选月份都共用
同一个 RNG，硬塞常数很容易让生成器抛 `RangeError` 后退回低档，不值得做。

真正可用的是「开包前先落盘」：卡片在翻牌/撕包前就写进了 `pending.cards`，而库存要
到撕包（`pending.opened=true`）时才扣。所以：

* 面板「透视当前包」直接显示这包内容与最高稀有度；
* 「放弃重抽」只清 `pending`、不扣库存，同一包可以反复重抽；
* 基础包可能在约 0.3 秒后自动进入撕包，来不及就 F5 后再放弃。

想指定卡面，直接造卡写入图鉴最省事。
