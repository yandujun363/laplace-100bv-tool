#!/usr/bin/env python3
"""laplace.live /100bv 礼物码(V1) 与卡片确定性生成的参考实现。

2026-12 版本（chunk 166e2itcmc_t-.js / 2s4jdc1nsotq6.js）静态分析结果：
稀有度从 5 档扩到 9 档（N / UC / R / SR / SSR / UR / SP / SSP / SEC），
排名区间改为由粉丝阈值反推（sj/sP），不再是写死的 lZ 表。
SEC 是特殊卡（ハイルラプラス，uid 0xC691A00E00A17），只能真卡，不参与生成。

用法:
    python3 giftcode.py decode V1._5jin2JfdgHvsIz2xTwdPA.1y8lmx2
    python3 giftcode.py encode-fake 1 44 0 97
    python3 giftcode.py encode-real 12345
    python3 giftcode.py profile 3669682847 7
    python3 giftcode.py find UR
"""
import base64
import math
import sys

M32 = 0xFFFFFFFF
# 排名<->id 双射里用到的模逆常量 (bundle 里是 BigInt("32810473473"))
INV = 32810473473
SPACE = 10 ** 11

# ---------------------------------------------------------------- 礼物码编解码

def xor_mask(text: str) -> str:
    """oF(): 逐字符 XOR，密钥 (153+29*i) % 256，自逆。"""
    return "".join(chr(ord(c) ^ ((153 + 29 * i) % 256)) for i, c in enumerate(text))


def fnv1a_base36(text: str) -> str:
    """oD(): FNV-1a 32bit -> base36，礼物码第三段。"""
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


def payload_for_fake(card_id: int, month: int, name_variant: int = 0, milestone: int = 0) -> str:
    return ".".join(["f"] + [str(v) for v in (card_id, month, name_variant, milestone)])


def payload_for_real(uid: int) -> str:
    return "b." + str(uid)


def _to_b36(n: int) -> str:
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    if n == 0:
        return "0"
    out = ""
    while n:
        out = digits[n % 36] + out
        n //= 36
    return out


def encode(card) -> str:
    """按 UI "复制礼物码" 的同一条路径生成: V1.<base64url(xor(payload))>.<fnv36(payload)>"""
    nums = [card["kind"]] + [
        _to_b36(v) if isinstance(v, int) else v
        for v in (
            (card["uid"],)
            if card["kind"] == "b"
            else (card["id"], card["month"], card["name_variant"], card["milestone"])
        )
    ]
    payload = ".".join(nums)
    b64 = base64.b64encode(xor_mask(payload).encode("latin-1")).decode("ascii")
    b64 = b64.replace("+", "-").replace("/", "_").replace("=", "")
    return f"V1.{b64}.{fnv1a_base36(payload)}"


def encode_fake(card_id: int, month: int, name_variant: int = 0, milestone: int = 0) -> str:
    return encode({"kind": "f", "id": card_id, "month": month,
                   "name_variant": name_variant, "milestone": milestone})


def encode_real(uid: int) -> str:
    return encode({"kind": "b", "uid": uid})


def decode(code: str):
    """oF(atob(...)) + oD 校验，返回 dict；不合法则抛 ValueError。"""
    parts = code.strip().split(".")
    if len(parts) != 3 or parts[0] != "V1":
        raise ValueError("invalid")
    _, b64, checksum = parts
    b64 = b64.replace("-", "+").replace("_", "/")
    b64 += "=" * (-len(b64) % 4)
    payload = xor_mask(base64.b64decode(b64).decode("latin-1"))
    if fnv1a_base36(payload) != checksum:
        raise ValueError("checksum mismatch")
    seg = payload.split(".")
    if seg[0] == "b" and len(seg) == 2:
        return {"kind": "real", "uid": int(seg[1], 36)}
    if seg[0] == "f" and len(seg) == 5:
        return {"kind": "fake", "id": int(seg[1], 36), "month": int(seg[2], 36),
                "name_variant": int(seg[3], 36), "milestone": int(seg[4], 36)}
    raise ValueError("unknown payload")

# ------------------------------------------------------- 卡片确定性生成 (bundle lE/lO)

def imul(a: int, b: int) -> int:
    return ((a & M32) * (b & M32)) & M32


def sV(e: int, t: int) -> float:
    """sV(id, salt): 32bit 混合 -> [0,1)，卡片所有"随机"属性的来源。"""
    n = (e & M32) ^ imul(e >> 32, 0x45D9F3B) ^ imul(t + 1, 0x6C8E9CF5)
    n = imul(n ^ (n >> 16), 0x21F0AAAD) & M32
    n = (n ^ (n >> 15)) & M32
    n = imul(n, 0x735A2D97) & M32
    n = (n ^ (n >> 15)) & M32
    return n / 2 ** 32


def sQ(e: int) -> int:
    """id -> 排名空间 [1, 1e11] 的双射。"""
    return 1 + ((e - 1) * 65537) % SPACE


def id_from_rank(p: int) -> int:
    """排名 -> id（bundle 里用 BigInt 做，等价写法）。"""
    return 1 + ((p - 1) * INV) % SPACE


# sU: 排名 -> 粉丝数 的分段锚点
SU = [(1, 6e6), (1e3, 1e6), (1e5, 1e5), (1e7, 1e4), (1e9, 1e3), (1e11, 0)]


def _sG(e, t, n, r, a):
    return r * math.exp(math.log(e / t) / math.log(n / t) * math.log(a / r))


def sH(rank: float) -> int:
    """排名 -> 峰值粉丝数（分段对数插值）。"""
    for i in range(1, len(SU)):
        n, r = SU[i - 1]
        a, ii = SU[i]
        if rank <= a:
            if rank == a:
                return int(ii)
            t = 1 if ii == 0 else 0
            return int(_sG(max(n, rank), n, a, r + t, ii + t) - t)
    return 0


def sX(card_id: int):
    """出道月份 / 生涯长度 / 是否毕业 / 上升用月数。"""
    debut = 24192 + int(132 * sV(card_id, 1))          # 距 1970-01 的月数
    n = 24323 - debut + 1                              # 到 2026-12
    graduated = n > 3 and 0.29 > sV(card_id, 2)
    career = 2 + int(sV(card_id, 3) * (n - 2)) if graduated else n
    rise = max(2, round(career * (0.24 + 0.76 * sV(card_id, 4))))
    return {"debut_month": debut, "career_length": career,
            "graduated": graduated, "rise": rise}


def sW(e: float, t: float, n: float) -> int:
    """按 rise 的平滑增长：monotone cubic ease。"""
    r = min(1, n / t)
    return int(e * r * r * (3 - 2 * r))


def followers(card_id: int, month: int) -> int:
    """sJ(id, month): 该月粉丝数，直接决定稀有度。"""
    return sW(sH(sQ(card_id)), sX(card_id)["rise"], month)


# 粉丝 -> 稀有度阈值（前端 sd）；findLast(f >= 阈值)，SEC 由特殊 uid 强制
TIER_THRESHOLDS = [
    ("N", 0),
    ("UC", 100),
    ("R", 1_000),
    ("SR", 10_000),
    ("SSR", 100_000),
    ("UR", 500_000),
    ("SP", 1_000_000),
    ("SSP", 2_000_000),
]


def tier_of(f: int) -> str:
    out = "N"
    for name, th in TIER_THRESHOLDS:
        if f >= th:
            out = name
    return out


def profile(card_id: int, month: int) -> dict:
    x = sX(card_id)
    f = followers(card_id, month)
    return {"id": card_id, "month": month, "peak": sH(sQ(card_id)), "followers": f,
            "tier": tier_of(f), **x, "hue": int(360 * sV(card_id, 14))}


def rank_for_fans(fans: float) -> int:
    """sj(fans)：最小的排名 r，使 sH(r) > fans（粉丝随排名单调不增）。"""
    lo, hi = 1, 10 ** 11 + 1
    while lo < hi:
        mid = (lo + hi) // 2
        if sH(mid) <= fans:
            hi = mid
        else:
            lo = mid + 1
    return lo


def rank_ranges():
    """前端 sP/sN：每个稀有度在 1e11 排名空间里的 [first,last]。"""
    names = [n for n, _ in TIER_THRESHOLDS] + ["SEC"]
    th = dict(TIER_THRESHOLDS)
    th["SEC"] = math.inf
    out = {}
    for i, name in enumerate(names):
        nxt = th[names[i + 1]] if i + 1 < len(names) else math.inf
        top = nxt - 1 if nxt != math.inf else math.inf
        first = rank_for_fans(top)
        last = rank_for_fans(th[name] - 1) - 1
        out[name] = (first, last)
    return out


# 排名空间区间（由上面的阈值反推，等价于前端 sN）
LZ = rank_ranges()


def find(tier: str, n: int = 5):
    """给出该稀有度的样例 (id, month)。做法与游戏内抽卡一致：先选排名再反查 id。"""
    first, last = LZ[tier]
    out = []
    p = first
    step = 1 if last - first < 2000 else max(1, (last - first) // (n * 4))
    while len(out) < n and p <= last:
        cid = id_from_rank(p)
        x = sX(cid)
        for month in (x["rise"], x["career_length"], 1):
            if followers(cid, month) and tier_of(followers(cid, month)) == tier:
                out.append((cid, month, followers(cid, month)))
                break
        p += step
    return out


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 1
    cmd = argv[1]
    if cmd == "decode":
        print(decode(argv[2]))
    elif cmd == "encode-fake":
        cid, month = int(argv[2]), int(argv[3])
        nv = int(argv[4]) if len(argv) > 4 else 0
        ms = int(argv[5]) if len(argv) > 5 else 0
        print(encode_fake(cid, month, nv, ms))
    elif cmd == "encode-real":
        print(encode_real(int(argv[2])))
    elif cmd == "profile":
        print(profile(int(argv[2]), int(argv[3])))
    elif cmd == "find":
        for row in find(argv[2], int(argv[3]) if len(argv) > 3 else 5):
            print("id=%-12d month=%-4d followers=%d" % row)
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
