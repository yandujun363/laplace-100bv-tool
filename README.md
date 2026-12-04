# 100B VTubers 辅助工具

## 目录

```
README.md                 本文
giftcode.py               礼物码编解码 + 卡片确定性生成 + 稀有度查找
realcard_code.py          真卡礼物码生成器（uid == B 站 mid）
100bv-toolkit.user.js     油猴面板：礼物码 / B 站造卡 / 图鉴删除 / 重置兑换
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

面板包含「真卡码 / 假卡码 / 从 B 站造真卡 / 图鉴删除 / 重置今日兑换」。

图鉴删除按 `collection` 展示（可搜昵称 / uid / id / 稀有度），点击「删除」后二次确认，
只移除该卡并同步清掉 `favorites` 里的同一个 key，不动库存和其它存档字段。

## 关于 RNG

开包用的是浏览器 `Math.random`，没有种子也没有加密随机源，**无法预测**下一包；
`Math.random` 可以在开包瞬间被临时替换，但权重、选 id、选月份共用同一个 RNG，
硬塞常数很容易让生成器抛 `RangeError` 后退回低档，没有稳定可用的 RNG 玩法。
想指定卡面，直接用造卡写入图鉴，或在图鉴里删除不要的卡。
