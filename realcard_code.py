#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
laplace.live /100bv —— 真卡（real card）礼物码生成器
====================================================================

用途：给一个 uid（**就是 B 站 mid**），直接产出该主播卡的礼物码。
不做任何名单校验（不联网、不查 roster）：名单能不能查到这张卡，由你自己的
替换方案保证。输入什么 uid，就输出什么码。

用法：
    python3 realcard_code.py 12345
    python3 realcard_code.py 12345 67890 100001
    python3 realcard_code.py --mid 12345                # --mid 只是别名，uid == mid
    python3 realcard_code.py https://space.bilibili.com/11073
    python3 realcard_code.py mid=11073                  # 也认 uid:11073
    python3 realcard_code.py --file uids.txt            # 一行一个 uid / mid / 空间链接
    python3 realcard_code.py --file uids.txt --json     # 每行一个 JSON
    python3 realcard_code.py 12345 --show-payload       # 顺带打印 payload

    # 纯脚本调用
    from realcard_code import code_for_uid, decode
    code_for_uid(12345)   -> "V1.xxxx.yyyy"


一、uid 就是 B 站 mid（不需要派生）
--------------------------------------------------------------------
    uid 与 B 站 mid 是同一个十进制整数，没有任何哈希/映射：

      * 名单 rows[0] 与 https://api.bilibili.com/x/web-interface/card?mid=<uid>
        返回的 card.mid 完全一致。样本：11073=hanser、282994=泠鸢yousa、
        11253297=多多poi丶、672328094=嘉然今天吃什么，
        连 3747571092687257 这种 16 位新号也能对上同名同头像；
      * 头像地址 = https://i{每位数字之和 % 3}.hdslb.com{face}，
        就是标准 B 站头像规则（module 363495: f(uid)=sum(digits)%3）；
      * room 是 B 站直播间号，guards 是大航海数，videos 是投稿数。

    所以 mid=11073 与 uid=11073 等价，脚本里的 --mid 只是别名。
    输入也接受 space.bilibili.com 链接和 mid=/uid: 前缀。

二、礼物码格式
--------------------------------------------------------------------
    V1 . <base64url(XOR(payload))> . <FNV-1a32(payload) 的 base36>

    payload（真卡）：  "b." + base36(uid)
    payload（假卡）：  "f." + base36(id) + "." + base36(month)
                             + "." + base36(nameVariant) + "." + base36(milestone)

    XOR 掩码：第 i 个字符  charCode ^ ((153 + 29*i) % 256)，自逆
    base64url：标准 base64 后把 "+" -> "-"、"/" -> "_"、去掉 "="
    校验和：FNV-1a 32bit（offset 0x811c9dc5、prime 0x1000193）后转小写 base36
    形态：/^V1\\.([\\w-]{2,70})\\.([a-z0-9]{1,7})$/

三、兑换时的客户端判定顺序
--------------------------------------------------------------------
    invalid      形态不对 / base64 解不开 / 校验和不符 / payload 段数不对
    unavailable  "b" 模式要求 uid 能在当天 roster 里查到（本脚本不做这步）
    owned        已拥有 lz = "b<uid>"
    limit        同一 UTC 日第 4 次兑换（giftCount 上限 3）
    ok           入图鉴，按 tier 给经验 L.Y = [1,1,2,4,8,12,16,24,32]
                 （9 档顺序 N,UC,R,SR,SSR,UR,SP,SSP,SEC，索引即档位）

    兑换全程在 update(save => ...) 里完成，没有任何 fetch，纯本地。
    日期用 Math.floor(Date.UTC(y,m,d)/864e5)，即 UTC 0 点重置。

四、真卡对象字段（前端 zod: lM = strictObject，多余字段会解析失败）
--------------------------------------------------------------------
    kind        "real"
    uid         int > 0
    name        string 1..100
    face        string <=512，正则
                /^(?:noface|\\/bfs\\/(?:face|garb|baselabs|album)\\/[\\w./-]+)$/
    followers   int >= 0     -> 决定 tier
    guards      int >= 0
    videos      int >= 0
    group       string <=120  （空串 = 个人势）
    room        int >= 0
    tier        "N"|"UC"|"R"|"SR"|"SSR"|"UR"|"SP"|"SSP"|"SEC"
                （前端会按 followers 重算，传入值只用于通过 schema）

    2026-12 版本阈值（前端 sy -> sv）：
        >= 2e6   -> SSP
        >= 1e6   -> SP
        >= 5e5   -> UR       （注意：UR 不再是 1e6 起）
        >= 1e5   -> SSR
        >= 1e4   -> SR
        >= 1e3   -> R
        >= 100   -> UC       （新档，取代原来 N 之上的一段）
        其它      -> N
        SEC 只能由特殊 uid 0xC691A00E00A17（ハイルラプラス）强制得到，
        普通 uid 无论粉丝多少都不会是 SEC。

五、名单（roster）字段（前端 zod: os / oi）
--------------------------------------------------------------------
    {
      "v": 1,
      "updatedAt": "2026-12-03T00:00:00+08:00",   // ISO8601，要带时区偏移
      "rows": [
        [uid, name, face, followers, guards, videos, group, room],
        ...
      ]
    }

    rows[i] 是 8 元组，位置固定：
        0 uid        int > 0
        1 name       string 1..100
        2 face       string，同四里的 face 正则
        3 followers  int >= 0   （tier 由这里推出，不接受外部传 tier）
        4 guards     int >= 0
        5 videos     int >= 0
        6 group      string <=120
        7 room       int >= 0

    说明：
      * 同一 uid 重复出现时前端只取第一条（n.has(uid) 就跳过）；
      * group 累计出现 >= 20 次才会进入 market 的 agency 过滤池；
      * 名单接口是 https://workers.vrp.moe/laplace/vtuber-roster，
        前端 fetch 后 ou(os.parse(json).rows) 转成 byTier / byUid 索引；
      * tier 由 followers 推出，唯独 uid 0xC691A00E00A17 会被强制成 SEC；
      * 名单只影响真卡（kind:"real"），假卡完全不依赖它。

六、存档字段（前端 zod: oZ，localStorage key = "laplace:100bv:v1"）
--------------------------------------------------------------------
    旧 key "laplace:100bvtubers:v1" 会在首次读取时迁移过来并删除。

    v                 1（字面量，改了整档作废）
    level             1 .. 1e7
    acknowledgedLevel 正整数（可选，可缺省）
    cells             0 .. 9            经验格，满 10 升一级并 +1 宝箱
    chests            int >= 0
    packsOpened       int >= 0          影响"前两包"新手保底
    sound             bool
    effects           "auto" | "full" | "lite"（新字段，默认 "auto"）
    tilt              bool（新字段，默认 false）
    selected          当前选中的包 id（不合法则回退 "basic:1"）
    inventory         { 包id: 数量 }     值 clamp 到 1e6；key 必须是合法包 id
    pending           null | {pack, cards[1..10], index, opened}
                      要求 cards.length === 该包 size、卡片 lz 不重复、
                      index < cards.length、(opened || index===0)
    parked            { 包id: 上面那个 pending 结构 }（每个都要自洽）
    collection        卡片数组（按 lz 去重；不合法项静默丢弃，不会打回默认档）
                      假卡要求 month <= careerLength(id)
                      真卡会被 transform 重算 tier = sy(uid, followers)，
                      即声明的 tier 无关紧要，粉丝数才是唯一依据
    favorites         string[]（只保留图鉴里存在的 lz）
    pity              { rClosed, srClosed, urClosed: bool, urMisses: 0..499 }
    drama             { medium: 1..6, major: 1..12, target: 6..7 }
    market            { slot, offers[6]（每项是包 id）, claimed[<=5],
                        basicAt, goldClaims }
    earned            { 奖杯id: 数量 }，有白名单 + 上限
    metrics           { 统计key: 数量 }，key 必须在白名单里
                      ["ten","gold","blue","twin","hot","dry","hotRun","dryRun",
                       "night","dawn","streak","dayRun","market","shares","gifts"]
    kinds             string[]（合法包 id 的 kind 段）
    lastOpenDay       天序号，-1 = 今天还没开过
    giftDay           天序号，-1 = 今天还没兑换过
    giftCount         0 .. 3            当天已兑换次数

    假卡 nameVariant 上限 4109（=4096 + 角色名池长度 - 1），milestone <= 143。

    卡片身份 lz：
        真卡  "b<uid>"（例：b12345）
        假卡  "<id>:<month>"（例：3669682847:7）

    包 id 语法未变：<kind>[/<arg>]:<size>，size ∈ {1,3,5,10}
        basic:1 / normal:3 / normal:5 / blue:3 / purple:1 / gold:1
        mega:10 / real:1 / goldReal:1
        agency/<团体名>:3、persona/<i>:3、content/<i>:3、era/<i>:3、
        indie:3 / company:3 / newcomer:5 / veteran:3 / model3d:3

七、免责
--------------------------------------------------------------------
    * 本站是 Vercel 前置 + immutable 缓存，发版后 chunk 哈希会变；
      本脚本只复刻礼物码算法，与构建号无关。
    * 本脚本不做名单校验，也不写存档。兑换是否成功取决于你自己的名单替换。
"""

import base64
import json
import re
import sys

M32 = 0xFFFFFFFF

# ---------------------------------------------------------------- 核心算法

def xor_mask(text: str) -> str:
    """前端 oF()：逐字符 XOR，密钥 (153 + 29*i) % 256，自逆。"""
    return "".join(chr(ord(c) ^ ((153 + 29 * i) % 256)) for i, c in enumerate(text))


def fnv1a_base36(text: str) -> str:
    """前端 oD()：校验和，FNV-1a 32bit -> 小写 base36。"""
    h = 0x811C9DC5
    for ch in text:
        h = ((h ^ ord(ch)) * 0x01000193) & M32
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    if h == 0:
        return "0"
    out = ""
    while h:
        out = digits[h % 36] + out
        h //= 36
    return out


def to_base36(n: int) -> str:
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    if n < 0:
        raise ValueError("uid 必须是非负整数")
    if n == 0:
        return "0"
    out = ""
    while n:
        out = digits[n % 36] + out
        n //= 36
    return out


def mid_to_uid(mid: int) -> int:
    """B 站 mid -> 游戏里的 uid。就是恒等映射：两者是同一个整数，不存在派生。

    保留这个函数只是为了让调用方的数据流显式：名单 rows[0] / API 的 card.mid /
    空间页 URL 里的数字，都可以原样当 uid 用。
    """
    if not isinstance(mid, int) or isinstance(mid, bool):
        raise TypeError("mid 必须是整数")
    if mid <= 0:
        raise ValueError("mid 必须是正整数")
    return mid


def parse_uid(token: str) -> int:
    """把用户输入解析成 uid(=mid)。支持纯数字、mid=/uid: 前缀、空间页链接。"""
    t = token.strip().strip('\'"')
    m = re.search(r"(?:mid|uid)\s*[=:]\s*(\d+)", t, re.I)
    if m:
        return mid_to_uid(int(m.group(1)))
    m = re.search(r"space\.bilibili\.com/(\d+)", t, re.I)
    if m:
        return mid_to_uid(int(m.group(1)))
    if re.fullmatch(r"\d+", t):
        return mid_to_uid(int(t))
    raise ValueError("看不懂的输入（要 uid/mid 数字，或 space.bilibili.com 链接）")


def real_payload(uid: int) -> str:
    """真卡的 payload：b.<base36(uid)>"""
    return "b." + to_base36(uid)


def encode_payload(payload: str) -> str:
    """payload -> V1.<base64url(XOR(payload))>.<fnv36(payload)>"""
    body = base64.b64encode(xor_mask(payload).encode("latin-1")).decode("ascii")
    body = body.replace("+", "-").replace("/", "_").replace("=", "")
    return "V1.%s.%s" % (body, fnv1a_base36(payload))


def code_for_uid(uid: int) -> str:
    """给 uid（=B站 mid），返回真卡礼物码（不做名单校验）。"""
    return encode_payload(real_payload(mid_to_uid(uid)))


def code_for_mid(mid: int) -> str:
    """code_for_uid 的别名，纯粹为了可读性。"""
    return code_for_uid(mid)


def decode(code: str) -> dict:
    """解码 + 校验和验证；返回 {"kind": "real", "uid": ...} 或 fake 四元组。"""
    parts = code.strip().split(".")
    if len(parts) != 3 or parts[0] != "V1":
        raise ValueError("invalid：不是 V1.<body>.<checksum> 形态")
    _, body, checksum = parts
    if not (2 <= len(body) <= 70):
        raise ValueError("invalid：body 长度不在 2..70")
    if not checksum or len(checksum) > 7 or not checksum.islower() or not checksum.isalnum():
        raise ValueError("invalid：checksum 必须是 1..7 位小写字母数字")
    body = body.replace("-", "+").replace("_", "/")
    body += "=" * (-len(body) % 4)
    try:
        raw = base64.b64decode(body, validate=True).decode("latin-1")
    except Exception as exc:  # noqa: BLE001
        raise ValueError("invalid：base64 解不开 (%s)" % exc) from exc
    payload = xor_mask(raw)
    if fnv1a_base36(payload) != checksum:
        raise ValueError("invalid：校验和不符")
    seg = payload.split(".")
    if seg[0] == "b" and len(seg) == 2:
        return {"kind": "real", "uid": int(seg[1], 36)}
    if seg[0] == "f" and len(seg) == 5:
        return {"kind": "fake", "id": int(seg[1], 36), "month": int(seg[2], 36),
                "name_variant": int(seg[3], 36), "milestone": int(seg[4], 36)}
    raise ValueError("invalid：payload 段数/前缀不对")


# ---------------------------------------------------------------- CLI

def _read_file(path: str):
    with open(path, "r", encoding="utf-8-sig") as fh:
        for line in fh:
            line = line.split("#", 1)[0].strip()
            if not line:
                continue
            for token in line.replace(",", " ").split():
                yield token


def main(argv) -> int:
    args = argv[1:]
    as_json = "--json" in args
    show_payload = "--show-payload" in args
    # --mid 只是别名：uid == B 站 mid，没有派生步骤
    args = [a for a in args if a not in ("--json", "--show-payload", "--mid")]

    if "-h" in args or "--help" in args:
        print(__doc__)
        return 0

    raws = []
    i = 0
    while i < len(args):
        if args[i] == "--file":
            if i + 1 >= len(args):
                print("--file 需要路径", file=sys.stderr)
                return 2
            raws.extend(_read_file(args[i + 1]))
            i += 2
        else:
            raws.extend(t for t in args[i].replace(",", " ").split() if t)
            i += 1

    if not raws:
        # 没有参数就当 stdin（一行一个 uid），便于管道/批处理
        if sys.stdin.isatty():
            print(__doc__)
            return 1
        raws = [t for line in sys.stdin for t in line.split("#", 1)[0].split()]

    bad = 0
    for token in raws:
        try:
            uid = parse_uid(token)
        except ValueError as exc:
            print("跳过非法输入 %r: %s" % (token, exc), file=sys.stderr)
            bad += 1
            continue
        try:
            code = code_for_uid(uid)
        except Exception as exc:  # noqa: BLE001
            print("uid=%s 失败: %s" % (token, exc), file=sys.stderr)
            bad += 1
            continue

        back = decode(code)                     # 自检：解回去必须等于原 uid
        assert back == {"kind": "real", "uid": uid}, (code, back)

        if as_json:
            row = {"uid": uid, "code": code}
            if show_payload:
                row["payload"] = real_payload(uid)
            print(json.dumps(row, ensure_ascii=False))
        elif show_payload:
            print("%d\t%s\t%s" % (uid, code, real_payload(uid)))
        else:
            print("%d\t%s" % (uid, code))

    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
