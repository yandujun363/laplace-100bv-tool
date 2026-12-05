// ==UserScript==
// @name         100B VTubers 工具箱（礼物码 / 造卡 / 图鉴 / 一键）
// @name:zh-CN   100B VTubers 工具箱（礼物码 / 造卡 / 图鉴 / 一键）
// @namespace    https://github.com/yandujun363/laplace-100bv-tool
// @version      1.3.0
// @description  在 laplace.live/100bv 页面右下角加一个面板：真卡/假卡礼物码、用 B 站接口造真卡写入图鉴、按图鉴删卡、一键重置每日兑换、一键删除全部虚构主播、重置市场 CD、连开全部卡包。
// @author       -
// @homepageURL  https://github.com/yandujun363/laplace-100bv-tool
// @homepage     https://github.com/yandujun363/laplace-100bv-tool
// @supportURL   https://github.com/yandujun363/laplace-100bv-tool/issues
// @source       https://github.com/yandujun363/laplace-100bv-tool
// @updateURL    https://raw.githubusercontent.com/yandujun363/laplace-100bv-tool/main/100bv-toolkit.user.js
// @downloadURL  https://raw.githubusercontent.com/yandujun363/laplace-100bv-tool/main/100bv-toolkit.user.js
// @match        https://laplace.live/100bv*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.bilibili.com
// @connect      api.live.bilibili.com
// @connect      workers.vrp.moe
// @noframes
// ==/UserScript==

/*
 * 算法来源：对 https://laplace.live/100bv 前端 bundle 的静态分析
 *   2026-12 版（Next.js/turbopack，站点从 Astro 换到 Next）：
 *     chunk 02ng_m--uxuwp.js   存档 store / 开包 / 市场 / 礼物码 / 界面
 *     chunk 2tzzsphes1f3t.js   卡面生成 / 稀有度 / 卡包池 / 卡包语法
 *
 * 礼物码（格式未变）
 *   V1.<base64url(XOR(payload))>.<FNV-1a32(payload) 的 base36>
 *   真卡 payload：b.<base36(uid)>              uid 就是 B 站 mid
 *   假卡 payload：f.<id>.<month>.<nameVariant>.<milestone>（都是 base36）
 *   XOR 掩码：第 i 个字符 ^ ((153 + 29*i) % 256)，自逆
 *   游戏里“复制礼物码”按钮就是这个编码，输入框接收同格式。
 *
 * 稀有度（9 档未变）
 *   N < UC < R < SR < SSR < UR < SP < SSP < SEC
 *   阈值：100 / 1e3 / 1e4 / 1e5 / 5e5 / 1e6 / 2e6 粉丝；
 *   SEC 只属于特殊 uid 0xC691A00E00A17（ハイルラプラス）。
 *   注意：2026-12 版开始，真卡的档位按「粉丝 + 1000 × 大航海数」重算（见 sI/sD），
 *   存档校验时会把偏低的 tier 改回计算值，偏高则保留。
 *
 * 存档
 *   localStorage["laplace:100bv:v1"]，zod 校验；新增 haptics 字段，effects 多了 "off"。
 *   写档一律「读当前档 → 改字段 → 整包校验 → 写回 → 派发 StorageEvent」，
 *   游戏侧 window.addEventListener("storage") 会重新读档，所以不用刷新页面。
 *   本脚本每次写入前会把上一份存档留到 "laplace:100bv:v1.bak"（只留最近一份）。
 *
 * 卡包
 *   id 语法 kind:size[ /参数]，size 1/3/5/10；kind → 货架:
 *     basic→basic、rare→blue、super→purple、mega→purple、real→purple、
 *     goldReal→gold、gold→gold；其余（agency/persona/...）→ normal
 *   市场 15 分钟一轮（market.slot = floor(now / 9e5)），
 *   免费 5 连包 CD 5 分钟（market.basicAt），金包按等级（(goldClaims+1)*10 级）。
 *
 * 造卡（B 站接口，均无需 Cookie）
 *   https://api.bilibili.com/x/web-interface/card?mid=        昵称/头像/粉丝/投稿数
 *   https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld   mid -> 直播间号
 *   https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topListNew
 *                                                             大航海人数 info.num
 *   企划（group）B 站拿不到：留空，或由面板里的输入框统一填写。
 *   真卡只写 collection；tier 会被游戏按 粉丝 + 1000×大航海 重算。
 */
(function () {
  'use strict';

  const SAVE_KEY = 'laplace:100bv:v1';
  const LEGACY_KEY = 'laplace:100bvtubers:v1';
  const BACKUP_KEY = 'laplace:100bv:v1.bak';
  // 油猴沙箱里 window 是代理，StorageEvent 要派发到页面自己的 window 才有人听
  const PAGE = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;

  // 排名 <-> id 双射：sQ(id) = 1 + (id-1)*65537 mod 1e11，其模逆是 32810473473
  const SPACE = 100000000000n;
  const INV = 32810473473n;

  // 各稀有度在 1e11 排名空间里的区间（对应 bundle 的 sQ/sK，由粉丝阈值反推）
  //   阈值：N 0 / UC 100 / R 1e3 / SR 1e4 / SSR 1e5 / UR 5e5 / SP 1e6 / SSP 2e6
  //   SEC 是特殊 uid 专属，不在生成区间里
  const TIER_ORDER = ['N', 'UC', 'R', 'SR', 'SSR', 'UR', 'SP', 'SSP', 'SEC'];
  const TIER_THRESHOLD = { N: 0, UC: 100, R: 1e3, SR: 1e4, SSR: 1e5, UR: 5e5, SP: 1e6, SSP: 2e6, SEC: Infinity };
  // 卡面“稀有度分值”（bundle 的 sC），用于 drama 判定
  const TIER_VALUE = { N: 0, UC: 0, R: 1, SR: 2, SSR: 3, UR: 3, SP: 4, SSP: 4, SEC: 4 };
  // 每张卡给的经验格（bundle 的 N.Y）
  const CELLS_BY_TIER = [1, 1, 2, 4, 8, 12, 16, 24, 32];
  const SEC_UID = 0xc691a00e00a17;
  const LZ = {
    N: [4612953354, 1e11],
    UC: [1000000001, 4612953353],
    R: [10000001, 1e9],
    SR: [100001, 1e7],
    SSR: [4001, 1e5],
    UR: [1001, 4000],
    SP: [70, 1000],
    SSP: [1, 69],
  };

  /* ------------------------------------------------------------------ 编解码 */

  const xorMask = (s) =>
    Array.from(s, (c, i) => String.fromCharCode(c.charCodeAt(0) ^ ((153 + 29 * i) % 256))).join('');

  const fnv36 = (s) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(36);
  };

  const toB36 = (n) => {
    if (!Number.isFinite(n) || n < 0) throw new Error('非法数字：' + n);
    return Math.trunc(n).toString(36);
  };

  const encodePayload = (payload) => {
    const x = xorMask(payload);
    const raw = String.fromCharCode.apply(null, Array.from(x, (c) => c.charCodeAt(0) & 0xff));
    const b64 = btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return 'V1.' + b64 + '.' + fnv36(payload);
  };

  // uid（B 站 mid）→ 真卡礼物码
  const codeForUid = (uid) => {
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error('uid 必须是正整数');
    return encodePayload('b.' + toB36(uid));
  };

  // id + 月份（+变体/目标）→ 假卡礼物码
  const codeForFake = (id, month, nameVariant, milestone) =>
    encodePayload(
      ['f', toB36(id), toB36(month), toB36(nameVariant || 0), toB36(milestone || 0)].join('.')
    );

  // 解回来做自检（也方便展示 payload）
  const decodeCode = (code) => {
    const parts = String(code).trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'V1') throw new Error('形态不对');
    const body = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = body + '='.repeat((4 - (body.length % 4)) % 4);
    const payload = xorMask(atob(pad));
    if (fnv36(payload) !== parts[2]) throw new Error('校验和不符');
    const seg = payload.split('.');
    if (seg[0] === 'b' && seg.length === 2) return { kind: 'real', uid: parseInt(seg[1], 36) };
    if (seg[0] === 'f' && seg.length === 5)
      return {
        kind: 'fake',
        id: parseInt(seg[1], 36),
        month: parseInt(seg[2], 36),
        nameVariant: parseInt(seg[3], 36),
        milestone: parseInt(seg[4], 36),
      };
    throw new Error('payload 不对');
  };

  /* --------------------------------------------------- 假卡的确定性属性（预览用） */

  const imul = Math.imul;

  // sV(id, salt) → [0,1)（bundle 的 oT/sV）
  function sV(e, t) {
    let n = (e >>> 0) ^ imul(Math.floor(e / 0x100000000), 0x45d9f3b) ^ imul((t + 1) | 0, 0x6c8e9cf5);
    n = imul(n ^ (n >>> 16), 0x21f0aaad);
    n = imul(n ^ (n >>> 15), 0x735a2d97);
    return ((n ^ (n >>> 15)) >>> 0) / 0x100000000;
  }

  // sQ(id) → 排名空间 [1, 1e11]
  const sQ = (id) => 1 + (((id - 1) % 1e11) * 65537) % 1e11;

  const SU = [
    [1, 6e6],
    [1e3, 1e6],
    [1e5, 1e5],
    [1e7, 1e4],
    [1e9, 1e3],
    [1e11, 0],
  ];

  const sG = (e, t, n, r, a) => r * Math.exp((Math.log(e / t) / Math.log(n / t)) * Math.log(a / r));

  // sH(rank) → 峰值粉丝数
  function sH(e) {
    for (let t = 1; t < SU.length; t++) {
      const [n, r] = SU[t - 1];
      const [a, i] = SU[t];
      if (e <= a) {
        if (e === a) return i;
        const adj = +(0 === i);
        return Math.floor(sG(Math.max(n, e), n, a, r + adj, i + adj) - adj);
      }
    }
    return 0;
  }

  // sX(id) → 出道月 / 生涯月数 / rise（bundle 的 oC）
  function sX(id) {
    const debut = 24192 + Math.floor(132 * sV(id, 1));
    const n = 24323 - debut + 1;
    const graduates = n > 3 && sV(id, 2) < 0.29;
    const career = graduates ? 2 + Math.floor(sV(id, 3) * (n - 2)) : n;
    const rise = Math.max(2, Math.round(career * (0.24 + 0.76 * sV(id, 4))));
    return { debut, career, rise, graduates };
  }

  const sW = (e, t, n) => {
    const r = Math.min(1, n / t);
    return Math.floor(e * r * r * (3 - 2 * r));
  };

  const followers = (id, month) => sW(sH(sQ(id)), sX(id).rise, month);

  // 粉丝 -> 稀有度（对应 bundle 的 sv）；SEC 只由特殊 uid 决定，这里不会返回
  const tierOf = (f) => {
    let tier = 'N';
    for (const t of TIER_ORDER) if (f >= TIER_THRESHOLD[t]) tier = t;
    return tier;
  };

  // 真卡档位：粉丝 + 1000 × 大航海（bundle 的 sI/sD），特殊 uid 强制 SEC
  const tierOfReal = (card) =>
    card.uid === SEC_UID ? 'SEC' : tierOf((card.followers || 0) + 1000 * (card.guards || 0));

  const idFromRank = (p) => Number(1n + (((BigInt(p) - 1n) * INV) % SPACE));

  // 在某个稀有度里随机挑一个 (id, month)：先随机排名→反查 id，再扫月份
  //   SP/SSP 的排名区间很窄（931 / 69），直接逐点抽即可
  function findFake(tier) {
    const range = LZ[tier];
    if (!range) return null;
    const [first, last] = range;
    if (last < first) return null;
    const span = last - first + 1;
    for (let attempt = 0; attempt < 400; attempt++) {
      const p = first + Math.floor(Math.random() * span);
      const id = idFromRank(p);
      const { career } = sX(id);
      const start = 1 + Math.floor(Math.random() * Math.max(1, career));
      for (let k = 0; k < career; k++) {
        const month = ((start + k - 1) % career) + 1;
        if (tierOf(followers(id, month)) === tier) return { id, month };
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ 卡包 */

  const PACK_SHELF = {
    basic: 'basic',
    rare: 'blue',
    super: 'purple',
    mega: 'purple',
    real: 'purple',
    goldReal: 'gold',
    gold: 'gold',
  };
  const PACK_SIZES = ['1', '3', '5', '10'];

  // 非内置 kind（普通包）的语法：agency/<group>、persona|content|era/<i>、indie 等
  const PACK_KINDS = new Set(['indie', 'company', 'newcomer', 'veteran', 'model3d']);
  const PACK_PARAM_KINDS = { persona: 10, content: 4, era: 4 };

  // kind:size[/参数] → { kind, size, shelf, rare, filter }（bundle 的 s3）
  function parsePackId(id) {
    const chunks = String(id == null ? '' : id).split(':');
    if (chunks.length !== 2) return null;
    const [head, sizeRaw] = chunks;
    if (!PACK_SIZES.includes(sizeRaw)) return null;
    const size = Number(sizeRaw);
    const rare = head.startsWith('rare+');
    const seg = (rare ? head.slice(5) : head).split('/');
    if (seg.length > 2) return null;
    const kind = seg[0];
    const arg = seg[1];
    if (!kind) return null;
    const mapped = PACK_SHELF[kind];
    if (mapped) {
      if (rare || arg !== undefined) return null;
      const sizeOk = size === (mapped === 'blue' ? 3 : kind === 'mega' ? 10 : 1);
      if (!sizeOk) return null;
      return { kind, size, shelf: mapped, rare: false };
    }
    const shelf = rare ? 'blue' : 'normal';
    if (shelf === 'blue' ? size !== 3 : size !== 3 && size !== 5) return null;
    const pack = { kind, size, shelf, rare };
    if (kind === 'agency') {
      if (!arg || arg.length > 1500) return null;
      let group;
      try {
        group = decodeURIComponent(arg);
      } catch {
        return null;
      }
      if (group.length > 250 || /[\p{Cc}]/u.test(group)) return null;
      pack.group = group;
      pack.filter = { kind: 'agency', name: group };
      return pack;
    }
    if (Object.prototype.hasOwnProperty.call(PACK_PARAM_KINDS, kind)) {
      if (arg === undefined || !/^\d+$/.test(arg)) return null;
      const index = Number(arg);
      if (index >= PACK_PARAM_KINDS[kind]) return null;
      pack.index = index;
      pack.filter = { kind, index };
      return pack;
    }
    if (!PACK_KINDS.has(kind) || arg !== undefined) return null;
    pack.filter =
      kind === 'company' ? { kind: 'corporate' } : kind === 'model3d' ? { kind: 'model', index: 1 } : { kind };
    return pack;
  }

  const isRealPack = (id) => {
    const p = parsePackId(id);
    return !!p && (p.kind === 'real' || p.kind === 'goldReal');
  };

  /* ------------------------------------------------ 抽卡权重（bundle 的 N.B/N.Z） */

  const W_LEVEL = [26e3, 14e3, 1e4, 400, 16, 4, 0.8, 0.2, 0.02];
  const W_FLAT = [650, 350, 500, 100, 8, 2, 0.8, 0.2, 0.02];
  const W_SECRET = [0.1, 0.008, 0.002, 8e-4, 2e-4, 2e-5];
  const REAL_W = { real: [0.02, 0.008, 0.002, 2e-4], goldReal: [0.1, 0.035, 0.015, 0.001] };
  const I_R = TIER_ORDER.indexOf('R');
  const I_SR = TIER_ORDER.indexOf('SR');
  const I_SSR = TIER_ORDER.indexOf('SSR');
  const I_UR = TIER_ORDER.indexOf('UR');

  const sumArr = (a) => a.reduce((x, y) => x + y, 0);
  const normArr = (a) => {
    const t = sumArr(a);
    return t ? a.map((x) => x / t) : a.map(() => 0);
  };

  const levelMix = (level) => {
    const t = Math.expm1(-0.045 * (level - 1)) / Math.expm1(-4.455);
    return normArr(W_LEVEL.map((v, i) => v ** (1 - t) * W_FLAT[i] ** t));
  };
  const MIX100 = levelMix(100);
  const MIX101 = levelMix(101);

  // 等级权重（bundle 的 lh）
  function levelWeights(level) {
    const t = levelMix(Math.max(1, level));
    if (level <= 100) return t;
    const r = W_SECRET.map((secret, i) => {
      const n = MIX100[3 + i];
      const a = MIX101[3 + i];
      return secret - (secret - n) * ((secret - a) / (secret - n)) ** (level - 100);
    });
    const n = (1 - t[I_R] - sumArr(r)) / (t[0] + t[1]);
    return [t[0] * n, t[1] * n, t[I_R], ...r];
  }

  // UR 保底加成（bundle 的 lm）
  function applyUrPity(w, level, pity) {
    if (level < 100 || !pity || pity.urClosed || !pity.urMisses) return w;
    const n = sumArr(w.slice(0, I_UR));
    if (!n) return w;
    const a = Math.min(n, pity.urMisses >= 499 ? 1 : pity.urMisses / 500);
    const k = (n - a) / n;
    return w.map((v, i) => (i < I_UR ? v * k : i === I_UR ? v + a : v));
  }

  // 普通包权重（bundle 的 N.B）
  function packWeights(level, packsOpened, pity, pack) {
    if (pack.kind === 'gold') return normArr(W_FLAT.map((v, i) => (i === I_SSR || i === I_UR ? v : 0)));
    const a = pack.kind === 'super' ? I_SR : pack.shelf === 'blue' || pack.kind === 'mega' ? I_R : 0;
    let w = a ? normArr(W_FLAT.map((v, i) => (i < a ? 0 : v))) : levelWeights(level);
    if (a === 0 && packsOpened >= 2) {
      w = w.slice();
      const n = w[0] + w[1];
      const rOff = pity && pity.rClosed ? 0 : Math.min(n, 0.8, 0.2 * (packsOpened - 1));
      const srOff = pity && pity.srClosed ? 0 : Math.min(n - rOff, 0.5, 0.02 * (packsOpened - 1));
      const keep = n ? (n - rOff - srOff) / n : 0;
      w[0] *= keep;
      w[1] *= keep;
      w[2] += rOff;
      w[3] += srOff;
    }
    return applyUrPity(w, level, pity);
  }

  // 真卡包权重（bundle 的 eu/e_）
  function realPackWeights(level, pity, pack, roster) {
    const base = pack.kind === 'goldReal' ? I_SSR : I_R;
    const table = REAL_W[pack.kind] || REAL_W.real;
    const r = table.map((w, i) => (roster && roster[TIER_ORDER[I_UR + i]] && roster[TIER_ORDER[I_UR + i]].length ? w : 0));
    const l = [0, 1, 2, 3, 4].map((t) => (roster && roster[TIER_ORDER[t]] ? roster[TIER_ORDER[t]].length : 0));
    const lw = levelWeights(level).slice(0, 5).map((v, t) => (t < base ? 0 : v));
    const i = l.some(Boolean) ? l : lw;
    const si = sumArr(i);
    if (!si) return lw.length ? lw : levelWeights(level);
    const s = (1 - sumArr(r)) / si;
    return applyUrPity([...i.map((v) => v * s), ...r], level, pity);
  }

  // 权重抽签（bundle 的 s9）
  const pickWeighted = (w, rnd) => {
    let r = Math.min(1 - Number.EPSILON, Math.max(0, rnd())) * sumArr(w);
    for (let i = 0; i < w.length; i++) if ((r -= w[i]) < 0) return i;
    for (let i = w.length - 1; i >= 0; i--) if (w[i] > 0) return i;
    return -1;
  };

  const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

  /* ------------------------------------------------------------ 主播名单（真卡池） */

  // bundle 里的特殊 SEC 卡，始终在「真卡池」里
  const SPECIAL_CARD = {
    kind: 'real',
    uid: SEC_UID,
    name: 'ハイルラプラス',
    face: '/bfs/face/c944965a564448a7e81d9016ea86175f4536fea0.jpg',
    followers: 4674,
    guards: 0,
    videos: 32,
    group: '',
    room: 0x1cf3899,
    tier: 'SEC',
  };

  const FACE_RE = /^(?:noface|\/bfs\/(?:face|garb|baselabs|album)\/[\w./-]+)$/;

  function normalizeFace(face) {
    let s = String(face || '').trim();
    if (!s) return 'noface';
    const m = /\/?(bfs\/(?:face|garb|baselabs|album)\/[\w./-]+)/.exec(s);
    if (!m) return 'noface';
    s = '/' + m[1];
    return FACE_RE.test(s) ? s : 'noface';
  }

  const toNonNeg = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };

  // 名单行（数组或对象都吃）→ 真卡
  function rosterRowToCard(row) {
    let uid, name, face, followers, guards, videos, group, room;
    if (Array.isArray(row)) {
      [uid, name, face, followers, guards, videos, group, room] = row;
    } else if (row && typeof row === 'object') {
      uid = row.uid ?? row.mid ?? row.id;
      name = row.name ?? row.uname;
      face = row.face ?? row.avatar;
      followers = row.followers ?? row.fans ?? row.follower;
      guards = row.guards ?? row.guard ?? row.crew;
      videos = row.videos ?? row.archive_count ?? row.video;
      group = row.group ?? row.agency ?? row.org;
      room = row.room ?? row.roomid ?? row.room_id;
    } else return null;
    const id = Number(uid);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const label = String(name || '').trim().slice(0, 100);
    if (!label) return null;
    const card = {
      kind: 'real',
      uid: id,
      name: label,
      face: normalizeFace(face),
      followers: toNonNeg(followers),
      guards: toNonNeg(guards),
      videos: toNonNeg(videos),
      group: String(group || '').trim().slice(0, 120),
      room: toNonNeg(room),
      tier: 'N',
    };
    card.tier = tierOfReal(card);
    return card;
  }

  function buildRosterTiers(rows) {
    const byTier = {};
    for (const t of TIER_ORDER) byTier[t] = [];
    for (const row of rows) {
      const card = rosterRowToCard(row);
      if (!card) continue;
      byTier[tierOfReal(card)].push(card);
    }
    if (!byTier.SEC.some((c) => c.uid === SEC_UID)) byTier.SEC.push({ ...SPECIAL_CARD });
    return byTier;
  }

  let rosterCache = null;

  const ROSTER_URL = 'https://workers.vrp.moe/laplace/vtuber-roster';

  // 优先走页面自己的 fetch（同源 CORS + 浏览器指纹，最不容易被 CF 拦），GM 请求兜底
  function fetchRosterRaw() {
    const viaPage = () => {
      if (!PAGE || typeof PAGE.fetch !== 'function') throw new Error('页面没有 fetch');
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 12000) : 0;
      return PAGE.fetch(ROSTER_URL, {
        mode: 'cors',
        credentials: 'omit',
        signal: ctrl ? ctrl.signal : undefined,
      })
        .then((res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .finally(() => clearTimeout(timer));
    };
    try {
      return Promise.resolve(viaPage()).catch(() => httpJSON(ROSTER_URL));
    } catch (e) {
      return httpJSON(ROSTER_URL);
    }
  }

  async function loadRoster() {
    if (rosterCache && Date.now() - rosterCache.at < 6 * 3600e3) return rosterCache.byTier;
    const data = await fetchRosterRaw();
    const rows = Array.isArray(data) ? data : Array.isArray(data && data.rows) ? data.rows : null;
    if (!rows || !rows.length) throw new Error('主播名单格式不对');
    const byTier = buildRosterTiers(rows);
    rosterCache = { byTier, at: Date.now() };
    return byTier;
  }

  const totalRoster = (byTier) => TIER_ORDER.reduce((n, t) => n + (byTier[t] ? byTier[t].length : 0), 0);

  /* ------------------------------------------------------------------ 存档读写 */

  const todayIndex = () => {
    const d = new Date();
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5);
  };

  const nonNegInt = (v) => Number.isInteger(v) && v >= 0;

  const isRealCard = (c) =>
    !!c &&
    c.kind === 'real' &&
    Number.isSafeInteger(c.uid) &&
    c.uid > 0 &&
    typeof c.name === 'string' &&
    c.name.length >= 1 &&
    c.name.length <= 100 &&
    typeof c.face === 'string' &&
    c.face.length <= 512 &&
    FACE_RE.test(c.face) &&
    nonNegInt(c.followers) &&
    nonNegInt(c.guards) &&
    nonNegInt(c.videos) &&
    typeof c.group === 'string' &&
    c.group.length <= 120 &&
    nonNegInt(c.room) &&
    TIER_ORDER.includes(c.tier) &&
    Object.keys(c).length === 10;

  const isFakeCard = (c) =>
    !!c &&
    c.kind === 'fake' &&
    Number.isSafeInteger(c.id) &&
    c.id >= 1 &&
    c.id <= 1e11 &&
    Number.isSafeInteger(c.month) &&
    c.month >= 1 &&
    c.month <= 132 &&
    Number.isSafeInteger(c.nameVariant) &&
    c.nameVariant >= 0 &&
    c.nameVariant <= 4109 &&
    Number.isSafeInteger(c.milestone) &&
    c.milestone >= 0 &&
    c.milestone <= 143 &&
    c.month <= sX(c.id).career &&
    Object.keys(c).length === 5;

  const isCard = (c) => isRealCard(c) || isFakeCard(c);

  const cardKeyOf = (c) => (c.kind === 'real' ? 'b' + c.uid : c.id + ':' + c.month);

  // 档位：真卡取存档值/计算值里更高的那个（与游戏 transform 一致），假卡按粉丝曲线
  function tierOfCard(c) {
    if (c.kind === 'real') {
      const computed = tierOfReal(c);
      return TIER_ORDER.indexOf(c.tier) > TIER_ORDER.indexOf(computed) ? c.tier : computed;
    }
    return tierOf(followers(c.id, c.month));
  }

  function readSave() {
    const raw = localStorage.getItem(SAVE_KEY) || localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    try {
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  // 写档前的结构校验：宁可拒绝写入，也不要把整档写坏
  //   （游戏侧绝大多数字段都有 .catch，唯独顶层结构和 v===1 是硬校验）
  function validateStructure(save) {
    if (!save || typeof save !== 'object' || save.v !== 1) return false;
    const num = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    if (!num(save.level, 1, 1e7)) return false;
    if (!num(save.cells, 0, 9)) return false;
    if (!nonNegInt(save.chests) || !nonNegInt(save.packsOpened)) return false;
    if (typeof save.selected !== 'string' || !parsePackId(save.selected)) return false;
    if (typeof save.sound !== 'boolean' || typeof save.tilt !== 'boolean') return false;
    if (save.haptics !== undefined && typeof save.haptics !== 'boolean') return false;
    if (!['auto', 'full', 'lite', 'off'].includes(save.effects)) return false;
    if (!Array.isArray(save.collection) || !save.collection.every((c) => c && typeof c === 'object')) return false;
    if (!Array.isArray(save.favorites) || !save.favorites.every((k) => typeof k === 'string')) return false;
    if (!save.inventory || typeof save.inventory !== 'object') return false;
    for (const [id, n] of Object.entries(save.inventory)) {
      if (!parsePackId(id)) return false;
      if (!Number.isInteger(n) || n < 1 || n > 1e6) return false;
    }
    if (!save.parked || typeof save.parked !== 'object' || Array.isArray(save.parked)) return false;
    if (!save.earned || typeof save.earned !== 'object') return false;
    if (!save.metrics || typeof save.metrics !== 'object') return false;
    if (!Array.isArray(save.kinds) || !save.kinds.every((k) => typeof k === 'string' && parsePackId(k))) return false;
    if (!num(save.lastOpenDay, -1, 1e15) || !num(save.giftDay, -1, 1e15)) return false;
    if (!num(save.giftCount, 0, 3)) return false;
    if (save.acknowledgedLevel !== undefined && !num(save.acknowledgedLevel, 1, 1e7)) return false;
    const p = save.pity;
    if (!p || typeof p !== 'object') return false;
    if (typeof p.rClosed !== 'boolean' || typeof p.srClosed !== 'boolean' || typeof p.urClosed !== 'boolean') return false;
    if (!num(p.urMisses, 0, 499)) return false;
    const d = save.drama;
    if (!d || typeof d !== 'object') return false;
    if (!num(d.medium, 1, 6) || !num(d.major, 1, 12) || !num(d.target, 6, 7)) return false;
    const m = save.market;
    if (!m || typeof m !== 'object') return false;
    if (!Number.isInteger(m.slot) || !nonNegInt(m.basicAt) || !nonNegInt(m.goldClaims)) return false;
    if (!Array.isArray(m.offers) || ![0, 6].includes(m.offers.length)) return false;
    if (!m.offers.every((o) => typeof o === 'string' && parsePackId(o))) return false;
    if (!Array.isArray(m.claimed) || !m.claimed.every((i) => num(i, 0, 5))) return false;
    if (save.pending === null) return true;
    const pd = save.pending;
    if (!pd || typeof pd !== 'object') return false;
    if (typeof pd.pack !== 'string' || !Array.isArray(pd.cards) || !pd.cards.every((c) => c && typeof c === 'object')) return false;
    if (!Number.isInteger(pd.index) || pd.index < 0 || typeof pd.opened !== 'boolean') return false;
    const pk = parsePackId(pd.pack);
    if (!pk || pd.cards.length !== pk.size || pd.index >= pd.cards.length) return false;
    if (!pd.opened && pd.index !== 0) return false;
    return true;
  }

  // 严格校验（卡面也要过）：用在恢复备份和测试上；写档时只对“本次生成的卡”额外查
  function validateSave(save) {
    if (!validateStructure(save)) return false;
    if (!save.collection.every(isCard)) return false;
    const keys = new Set(save.collection.map(cardKeyOf));
    if (keys.size !== save.collection.length) return false;
    if (save.favorites.some((k) => !keys.has(k))) return false;
    if (save.pending && !save.pending.cards.every(isCard)) return false;
    if (save.pending && new Set(save.pending.cards.map(cardKeyOf)).size !== save.pending.cards.length) return false;
    return true;
  }

  function backupSave() {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (raw && raw.length < 4e6) localStorage.setItem(BACKUP_KEY, raw);
    } catch {
      /* 存储满/隐私模式就算了 */
    }
  }

  // 整包写入：校验 → 留备份 → 写回 → 通知页面（游戏侧监听 storage 会重读档）
  //   opts.cards === false：只查结构，不查已有卡面（老存档里可能有游戏自己会丢掉的卡）
  function writeSave(next, opts) {
    const loose = !!(opts && opts.cards === false);
    const good = loose ? validateStructure(next) : validateSave(next);
    if (!good) throw new Error('存档校验失败，已中止写入（存档未改动）');
    backupSave();
    const payload = JSON.stringify(next);
    localStorage.setItem(SAVE_KEY, payload);
    for (const target of [PAGE, window]) {
      try {
        target.dispatchEvent(new StorageEvent('storage', { key: SAVE_KEY, newValue: payload }));
      } catch {
        /* 老浏览器兜底：刷新页面 */
      }
    }
    return next;
  }

  // 只改传入的字段，其余原样写回
  function patchSave(patch, opts) {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    return writeSave(Object.assign({}, cur, patch), opts);
  }

  function restoreBackup() {
    let raw = null;
    try {
      raw = localStorage.getItem(BACKUP_KEY);
    } catch {
      /* ignore */
    }
    if (!raw) throw new Error('还没有备份（每次本脚本写档前会自动留一份）');
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('备份已损坏');
    }
    if (!validateSave(data)) throw new Error('备份没通过校验，不敢写回去');
    return writeSave(data);
  }

  const giftToday = (save) => (save && save.giftDay === todayIndex() ? save.giftCount || 0 : 0);

  const ownedKeys = (save) => {
    const set = new Set();
    for (const c of save.collection || []) set.add(cardKeyOf(c));
    for (const pk of Object.values(save.parked || {})) {
      for (const c of (pk && pk.cards) || []) set.add(cardKeyOf(c));
    }
    if (save.pending) for (const c of save.pending.cards || []) set.add(cardKeyOf(c));
    return set;
  };

  const packEntries = (save) =>
    Object.entries((save && save.inventory) || {})
      .filter(([id, n]) => Number.isInteger(n) && n > 0 && parsePackId(id))
      .sort((a, b) => b[1] - a[1]);

  /* -------------------------------------------------- B 站接口造卡（GM 跨域） */

  const gmXhr = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null;

  // GM_xmlhttpRequest 自带跨域权限；没授权时给出明确报错
  function httpJSON(url) {
    if (!gmXhr) return Promise.reject(new Error('缺少 GM_xmlhttpRequest 权限，重装脚本试试'));
    return new Promise((resolve, reject) => {
      gmXhr({
        method: 'GET',
        url,
        timeout: 20000,
        headers: { Accept: 'application/json' },
        onload: (res) => {
          if (res.status < 200 || res.status >= 300) {
            return reject(new Error('HTTP ' + res.status));
          }
          try {
            resolve(JSON.parse(res.responseText));
          } catch {
            reject(new Error('响应不是 JSON'));
          }
        },
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('请求超时')),
      });
    });
  }

  const toInt = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };

  // 头像只能是 /bfs/(face|garb|baselabs|album)/... 形式，其余一律 noface
  function facePathOf(url) {
    const m = /\/(bfs\/(?:face|garb|baselabs|album)\/[\w./-]+)/.exec(String(url || ''));
    return m ? '/' + m[1] : 'noface';
  }

  // mid -> 完整真卡。接口全部无需 Cookie：
  //   card         昵称 / 头像 / 粉丝 / 投稿数
  //   getRoomInfoOld mid -> 直播间号
  //   topListNew   直播间的大航海人数 info.num
  async function fetchRealCard(mid, group) {
    const cardRes = await httpJSON('https://api.bilibili.com/x/web-interface/card?mid=' + mid);
    if (!cardRes || cardRes.code !== 0 || !cardRes.data || !cardRes.data.card) {
      throw new Error('名片接口 code=' + (cardRes && cardRes.code));
    }
    const d = cardRes.data;
    const c = d.card;
    const name = String(c.name || '').trim().slice(0, 100);
    if (!name) throw new Error('拿不到昵称');

    let room = 0;
    try {
      const ri = await httpJSON('https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=' + mid);
      if (ri && ri.code === 0 && ri.data) room = toInt(ri.data.roomid);
    } catch {
      /* 没有直播间就算了，room=0 合法 */
    }

    let guards = 0;
    if (room) {
      try {
        const g = await httpJSON(
          'https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topListNew' +
            '?ruid=' + mid + '&roomid=' + room + '&page=1&page_size=10'
        );
        if (g && g.code === 0 && g.data && g.data.info) guards = toInt(g.data.info.num);
      } catch {
        /* 大航海接口失败按 0 处理 */
      }
    }

    const fans = toInt(d.follower != null ? d.follower : c.fans);
    const card = {
      kind: 'real',
      uid: mid,
      name,
      face: facePathOf(c.face),
      followers: fans,
      guards,
      videos: toInt(d.archive_count),
      group: String(group || '').trim().slice(0, 120),
      room,
      tier: 'N',
    };
    card.tier = tierOfReal(card);
    return card;
  }

  // 只往 collection 追加，已存在的按 key 跳过；其余字段原样写回
  function appendCards(cards) {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    const col = Array.isArray(cur.collection) ? cur.collection.slice() : [];
    const have = new Set(col.map(cardKeyOf));
    const added = [];
    let skipped = 0;
    for (const c of cards) {
      if (!isCard(c)) {
        skipped++;
        continue;
      }
      const k = cardKeyOf(c);
      if (have.has(k)) {
        skipped++;
        continue;
      }
      have.add(k);
      col.push(c);
      added.push(c);
    }
    if (added.length) patchSave({ collection: col }, { cards: false });
    return { added: added.length, skipped, total: col.length };
  }

  /* --------------------------------------------------------------- 抽卡与连开 */

  // 抽到哪张：真卡包从名单里取，普通包按确定性生成器造一张
  function pickFakeCard(tier, seen) {
    if (!LZ[tier]) return null;
    for (let i = 0; i < 60; i++) {
      const f = findFake(tier);
      if (!f) return null;
      if (!seen.has(f.id + ':' + f.month)) {
        return { kind: 'fake', id: f.id, month: f.month, nameVariant: 0, milestone: 0 };
      }
    }
    return null;
  }

  function pickRealCard(tier, seen, roster) {
    const list = roster && roster[tier];
    if (!list || !list.length) return null;
    for (let i = 0; i < 16; i++) {
      const c = list[Math.floor(Math.random() * list.length)];
      if (!seen.has('b' + c.uid)) return { ...c, tier: tierOfReal(c) };
    }
    for (const c of list) if (!seen.has('b' + c.uid)) return { ...c, tier: tierOfReal(c) };
    return null;
  }

  function drawOne(save, pack, seen, roster) {
    const real = pack.kind === 'real' || pack.kind === 'goldReal';
    let w = real
      ? realPackWeights(save.level, save.pity, pack, roster)
      : packWeights(save.level, save.packsOpened || 0, save.pity, pack);
    for (let guard = 0; guard < 40; guard++) {
      if (!w || !w.length || !(sumArr(w) > 0)) return null;
      const ti = pickWeighted(w, Math.random);
      if (ti < 0) return null;
      const card = real ? pickRealCard(TIER_ORDER[ti], seen, roster) : pickFakeCard(TIER_ORDER[ti], seen);
      if (card) return isCard(card) ? card : null;
      w = w.slice();
      w[ti] = 0;
    }
    return null;
  }

  // 一包 size 张，抽不出来就整包放弃（不会写进存档）
  function drawPackCards(save, pack, seen, roster) {
    const out = [];
    for (let i = 0; i < pack.size; i++) {
      const card = drawOne(save, pack, seen, roster);
      if (!card) return null;
      seen.add(cardKeyOf(card));
      out.push(card);
    }
    return out;
  }

  // 卡面“价值”，只用于 drama（bundle 的 sJ 的近似）
  function cardValue(c) {
    if (c.kind === 'real') return 9 + (TIER_VALUE[tierOfCard(c)] || 0);
    const x = sX(c.id);
    let v = TIER_VALUE[tierOf(followers(c.id, c.month))] || 0;
    if (c.month === 1) v += 4;
    if (x.graduates && c.month === x.career) v += 6;
    return v;
  }

  // 保底/UR 计数（bundle 的 eL）
  function pityStep(pity, level, tierIndex) {
    if (tierIndex >= I_UR) return { ...pity, urClosed: true, urMisses: 0 };
    if (level < 100 || pity.urClosed) return pity;
    return { ...pity, urMisses: Math.min(499, (pity.urMisses || 0) + 1) };
  }

  // 消费一包并把整套卡写进 collection（bundle 的 reveal + X，省掉了 earned 结算）
  function revealPack(save, packId, cards, pack) {
    const inv = { ...(save.inventory || {}) };
    const left = (inv[packId] || 0) - 1;
    if (left > 0) inv[packId] = left;
    else delete inv[packId];

    const tiers = cards.map((c) => Math.max(0, TIER_ORDER.indexOf(tierOfCard(c))));
    const maxTier = Math.max(...tiers);
    const value = Math.max(...cards.map(cardValue));

    const drama = {
      medium:
        value >= (save.drama.medium === 1 ? save.drama.target : 6)
          ? randInt(3, 6)
          : Math.max(1, save.drama.medium - 1),
      target: value >= 6 ? randInt(6, 7) : save.drama.target,
      major: value >= 9 ? randInt(9, 12) : Math.max(1, save.drama.major - 1),
    };

    let level = save.level;
    let cells = save.cells;
    let pity = {
      ...save.pity,
      rClosed: save.pity.rClosed || maxTier >= I_R,
      srClosed: save.pity.srClosed || maxTier >= I_SR,
    };
    for (const ti of tiers) {
      pity = pityStep(pity, level, ti);
      cells += CELLS_BY_TIER[ti] || 1;
      level += Math.floor(cells / 10);
      cells %= 10;
    }

    const metrics = { ...(save.metrics || {}) };
    const bump = (k) => {
      metrics[k] = (metrics[k] || 0) + 1;
    };
    if (pack.size === 10) bump('ten');
    if (pack.shelf === 'blue' || pack.shelf === 'purple') bump('blue');
    if (pack.shelf === 'gold') bump('gold');
    if (tiers.filter((t) => t >= I_SR).length >= 2) bump('twin');
    if (maxTier >= I_R) {
      bump('hotRun');
      metrics.dryRun = 0;
    } else {
      bump('dryRun');
      metrics.hotRun = 0;
    }
    metrics.hot = Math.max(metrics.hot || 0, metrics.hotRun || 0);
    metrics.dry = Math.max(metrics.dry || 0, metrics.dryRun || 0);
    const hour = new Date().getHours();
    if (hour < 5) bump('night');
    else if (hour < 8) bump('dawn');
    const day = todayIndex();
    if (day !== save.lastOpenDay) {
      metrics.dayRun = day === save.lastOpenDay + 1 ? (metrics.dayRun || 0) + 1 : 1;
    }
    metrics.streak = Math.max(metrics.streak || 0, metrics.dayRun || 0);

    const kindKey = packId.split(':')[0];
    const kinds = (save.kinds || []).some((k) => String(k).split(':')[0] === kindKey)
      ? save.kinds
      : [...(save.kinds || []), packId];

    return {
      ...save,
      collection: [...save.collection, ...cards],
      inventory: inv,
      pending: null,
      packsOpened: (save.packsOpened || 0) + 1,
      level,
      cells,
      pity,
      drama,
      metrics,
      kinds,
      lastOpenDay: day,
    };
  }

  const nextFrame = () => new Promise((r) => setTimeout(r, 16));

  // 连开：把仓库里所有包都开掉，每 20 包落一次盘
  async function openAllPacks(report) {
    const first = readSave();
    if (!first) throw new Error('还没有存档，先在游戏里开个包');
    if (first.pending) throw new Error('有没翻完的卡包，先开完再连开');

    const entries = packEntries(first);
    if (!entries.length) throw new Error('仓库里没有卡包');

    const needsReal = entries.some(([id]) => isRealPack(id));
    let roster = null;
    let rosterErr = '';
    if (needsReal) {
      report('正在取主播名单…');
      try {
        roster = await loadRoster();
      } catch (e) {
        roster = null;
        rosterErr = String((e && e.message) || e);
      }
    }

    const CAP = 800;
    let skipped = 0;
    let eligible = 0;
    const queue = [];
    for (const [id, n] of entries) {
      const pack = parsePackId(id);
      if (!pack) {
        skipped += n;
        continue;
      }
      if ((pack.kind === 'real' || pack.kind === 'goldReal') && !roster) {
        skipped += n;
        continue;
      }
      eligible += n;
      for (let i = 0; i < n && queue.length < CAP; i++) queue.push(id);
    }
    if (eligible > queue.length) skipped += eligible - queue.length;
    if (!queue.length) {
      throw new Error(
        rosterErr ? '要开真卡包但拿不到主播名单：' + rosterErr : '没有可开的包'
      );
    }


    let save = first;
    let packs = 0;
    let cards = 0;
    let dirty = false;
    const tierBar = {};

    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      const pack = parsePackId(id);
      const cur = save.inventory && save.inventory[id];
      if (!cur || cur < 1) continue;
      const seen = ownedKeys(save);
      const drawn = drawPackCards(save, pack, seen, roster);
      if (!drawn) {
        skipped += 1;
        continue;
      }
      save = revealPack(save, id, drawn, pack);
      dirty = true;
      packs += 1;
      cards += drawn.length;
      for (const c of drawn) {
        const t = tierOfCard(c);
        tierBar[t] = (tierBar[t] || 0) + 1;
      }
      if (dirty && ((i + 1) % 20 === 0 || i === queue.length - 1)) {
        writeSave(save, { cards: false });
        dirty = false;
        report(`连开中… ${packs} 包 · 新增 ${cards} 张`);
        await nextFrame();
      }
    }
    if (dirty) writeSave(save, { cards: false });

    return { packs, cards, skipped, tierBar, rosterErr, roster: roster ? totalRoster(roster) : 0 };
  }

  /* ------------------------------------------------------------- 批量删除 / 市场 */

  // 只动 collection / favorites，其余字段原样保留
  function deleteCards(keys) {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    const drop = new Set(keys);
    const col = Array.isArray(cur.collection) ? cur.collection : [];
    const kept = col.filter((c) => !drop.has(cardKeyOf(c)));
    if (kept.length === col.length) return 0;
    const favs = (Array.isArray(cur.favorites) ? cur.favorites : []).filter((k) => !drop.has(k));
    patchSave({ collection: kept, favorites: favs }, { cards: false });
    return col.length - kept.length;
  }

  function deleteAllFake() {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    if (cur.pending) throw new Error('有没翻完的卡包，先开完再删');
    const col = Array.isArray(cur.collection) ? cur.collection : [];
    const keys = col.filter((c) => c.kind === 'fake').map(cardKeyOf);
    if (!keys.length) return 0;
    const drop = new Set(keys);
    const kept = col.filter((c) => !drop.has(cardKeyOf(c)));
    const favs = (Array.isArray(cur.favorites) ? cur.favorites : []).filter((k) => !drop.has(k));
    patchSave({ collection: kept, favorites: favs }, { cards: false });
    return keys.length;
  }

  // 市场：15 分钟轮换（slot / offers / claimed）+ 免费 5 连包 CD（basicAt）
  function resetMarket() {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    const market = Object.assign({}, cur.market, {
      slot: -1,
      offers: [],
      claimed: [],
      basicAt: 0,
    });
    patchSave({ market }, { cards: false });
    return market;
  }

  /* ---------------------------------------------------------------------- UI */

  const CSS = `
:host{all:initial}
.wrap{
  --bg: var(--color-bg, #171e17);
  --fg: var(--color-fg, #e7efe7);
  --accent: #c4b7ff;
  --panel: color-mix(in oklab, var(--bg) 96%, var(--accent));
  --rim: color-mix(in oklab, var(--fg) 18%, var(--bg));
  --soft: color-mix(in oklab, var(--fg) 7%, var(--bg));
  font: 13.5px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif;
  color: var(--fg);
  position: fixed; z-index: 2147483000;
  max-width: 100vw;
}
.fab{
  position: fixed; right: 18px; bottom: 18px;
  width: 48px; height: 48px; border-radius: 50%;
  display: grid; place-items: center; cursor: pointer;
  background: color-mix(in oklab, var(--accent) 82%, var(--bg));
  color: #1b1726; border: 1px solid color-mix(in oklab, var(--accent) 60%, var(--bg));
  box-shadow: 0 8px 24px rgba(0,0,0,.45);
  transition: transform .15s ease, filter .15s ease;
}
.fab:hover{ transform: translateY(-2px); filter: brightness(1.06) }
.fab svg{ width: 22px; height: 22px }
.panel{
  position: fixed; right: 16px; bottom: 78px;
  width: min(470px, calc(100vw - 24px));
  max-height: min(86vh, 940px);
  overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain;
  scrollbar-gutter: stable;
  background: var(--panel); color: var(--fg);
  border: 1px solid var(--rim); border-radius: 20px;
  box-shadow: 0 18px 48px rgba(0,0,0,.5);
  padding: 16px 16px 14px;
  display: none;
}
.panel.open{ display: block }
.head{ display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px }
.title{ font-family: "Barlow Condensed", ui-sans-serif, system-ui, sans-serif;
  font-size: 17px; font-weight: 600; letter-spacing: .02em; display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; min-width:0 }
.title small{ font-size: 11px; font-weight: 500; opacity: .55; letter-spacing: 0 }
.x{ cursor:pointer; border:0; background:transparent; color:var(--fg); opacity:.6; font-size:16px; line-height:1; padding:4px 6px; border-radius:8px }
.x:hover{ opacity:1; background: var(--soft) }
.sec{ border-top: 1px solid var(--rim); padding-top: 10px; margin-top: 10px }
.sec:first-of-type{ border-top: 0; padding-top: 0; margin-top: 0 }
.lbl{ font-size: 11px; letter-spacing: .08em; text-transform: uppercase; opacity: .55; margin-bottom: 6px }
.row{ display:flex; gap:6px; align-items:center; flex-wrap:wrap; min-width:0 }
.row + .row{ margin-top: 6px }
input, textarea{
  flex: 1 1 auto; min-width: 0; width: 100%;
  background: var(--soft); color: var(--fg);
  border: 1px solid var(--rim); border-radius: 10px;
  padding: 6px 8px; font: inherit; font-variant-numeric: tabular-nums;
  outline: none; box-sizing: border-box;
}
input:focus, textarea:focus{ border-color: color-mix(in oklab, var(--accent) 65%, var(--rim)) }
textarea{ resize: vertical; min-height: 56px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
  white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: hidden }
button{
  cursor: pointer; font: inherit; color: var(--fg);
  background: var(--soft); border: 1px solid var(--rim); border-radius: 10px;
  padding: 6px 10px; white-space: nowrap; transition: background .12s ease, border-color .12s ease;
}
button:hover{ background: color-mix(in oklab, var(--fg) 13%, var(--bg)) }
button:active{ transform: translateY(.5px) }
button:disabled{ opacity: .5; cursor: default }
button.primary{ background: color-mix(in oklab, var(--accent) 78%, var(--bg)); color:#1b1726; border-color: color-mix(in oklab, var(--accent) 55%, var(--bg)); font-weight: 600 }
button.primary:hover{ filter: brightness(1.05) }
button.danger{ color:#ff9fe0; border-color: color-mix(in oklab, #ff9fe0 38%, var(--rim)) }
.chips{ display:flex; flex-wrap:wrap; gap:6px; margin-top:6px }
.chip{ padding: 3px 8px; font-size: 12px; border-radius: 999px }
.stat{ display:flex; align-items:center; justify-content:space-between; gap:8px; font-variant-numeric: tabular-nums; min-width:0 }
.stat b{ font-weight:650 }
.stat span:last-child{ overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
.hint{ font-size: 11px; opacity: .5; margin-top: 6px; line-height: 1.45 }
.pv{ font-size: 11.5px; opacity: .78; margin-top: 4px; min-height: 0; overflow-wrap: anywhere }
.out{ margin-top: 6px; display:none }
.out.show{ display:block }
.warn{ color:#ffc861 }
.dex{
  margin-top: 8px; max-height: 260px; overflow-y: auto; overflow-x: hidden;
  border: 1px solid var(--rim); border-radius: 12px;
  background: color-mix(in oklab, var(--bg) 90%, var(--fg));
}
.dexrow{
  display: flex; align-items: center; gap: 8px;
  padding: 6px 9px; border-bottom: 1px solid color-mix(in oklab, var(--rim) 60%, transparent);
  font-size: 12.5px; min-width: 0;
}
.dexrow:last-child{ border-bottom: 0 }
.dexrow .t{ flex: 0 0 42px; font-weight: 650; opacity: .85 }
.dexrow .n{ flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.dexrow .k{ flex: 0 1 auto; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .45; font-size: 11px; font-variant-numeric: tabular-nums }
.dexrow button{ flex: 0 0 auto; padding: 3px 8px; font-size: 11.5px; border-radius: 8px }
.dexrow button.del{ color: #ff9fe0; border-color: color-mix(in oklab, #ff9fe0 38%, var(--rim)) }
.dexempty{ padding: 10px; opacity: .5; font-size: 12px }
/* 细滚动条：Firefox + Chromium */
.panel, .dex, textarea{ scrollbar-width: thin; scrollbar-color: color-mix(in oklab, var(--fg) 26%, transparent) transparent }
.panel::-webkit-scrollbar, .dex::-webkit-scrollbar, textarea::-webkit-scrollbar{ width: 8px; height: 8px }
.panel::-webkit-scrollbar-track, .dex::-webkit-scrollbar-track, textarea::-webkit-scrollbar-track{ background: transparent }
.panel::-webkit-scrollbar-thumb, .dex::-webkit-scrollbar-thumb, textarea::-webkit-scrollbar-thumb{
  background: color-mix(in oklab, var(--fg) 24%, transparent);
  border-radius: 999px; border: 2px solid transparent; background-clip: padding-box;
}
.panel::-webkit-scrollbar-thumb:hover, .dex::-webkit-scrollbar-thumb:hover, textarea::-webkit-scrollbar-thumb:hover{
  background: color-mix(in oklab, var(--fg) 38%, transparent); background-clip: padding-box;
}
.panel::-webkit-scrollbar-corner, .dex::-webkit-scrollbar-corner{ background: transparent }
@media (max-width: 560px){
  .panel{ left: 12px; right: 12px; width: auto; bottom: 72px; padding: 14px 13px 12px; border-radius: 16px }
  .fab{ right: 14px; bottom: 14px }
}
`;

  const ICON_GIFT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12v9H4v-9"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>`;

  function build() {
    const host = document.createElement('div');
    host.id = 'vt-100b-toolkit';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${CSS}</style>
      <div class="wrap">
        <button class="fab" part="fab" title="100B 工具箱">${ICON_GIFT}</button>
        <div class="panel" role="dialog" aria-label="100B 工具箱">
          <div class="head">
            <div class="title">100B 工具箱<small>礼物码 · 造卡 · 图鉴 · 一键</small></div>
            <button class="x" title="关闭">✕</button>
          </div>

          <div class="sec">
            <div class="stat"><span>兑换次数</span><span id="stat-gift">—</span></div>
            <div class="chips">
              <button id="reset-gift" class="primary">重置今日兑换</button>
              <button id="refresh">刷新状态</button>
            </div>
            <div class="hint">重置只改 <code>giftDay/giftCount</code>，其余存档字段原样写回；不用刷新页面。</div>
          </div>

          <div class="sec">
            <div class="lbl">一键操作</div>
            <div class="chips">
              <button id="open-all" class="primary">连开全部包</button>
              <button id="del-fake" class="danger">删除全部虚构主播</button>
              <button id="reset-market">重置市场 CD</button>
              <button id="restore-bak">恢复上次备份</button>
            </div>
            <div class="stat"><span>仓库卡包</span><span id="stat-inv">—</span></div>
            <div class="stat"><span>市场</span><span id="stat-market">—</span></div>
            <div class="pv" id="one-pv"></div>
            <div class="hint">
              <b>连开全部包</b>：把仓库里所有卡包一次开完（按游戏本来的权重抽，真卡包从主播名单里取卡；
              每 20 包落一次档，可以中途停）。<br>
              <b>删除全部虚构主播</b>：从图鉴里清掉所有 <code>kind=fake</code> 的卡，并同步 <code>favorites</code>。<br>
              <b>重置市场 CD</b>：清空 15 分钟轮换和市场 6 格领取状态，把免费 5 连包 CD 清零。<br>
              每次写档前都会把上一份存档留到 <code>laplace:100bv:v1.bak</code>，写坏了可以「恢复上次备份」。
            </div>
          </div>

          <div class="sec">
            <div class="lbl">真卡礼物码（输入 B 站 mid）</div>
            <div class="row">
              <input id="uid" inputmode="numeric" placeholder="11073 或 space.bilibili.com/11073，可逗号分隔" />
              <button id="gen-real" class="primary">生成</button>
            </div>
            <div class="out" id="out-real">
              <textarea id="code-real" readonly spellcheck="false"></textarea>
              <div class="row"><button id="copy-real">复制全部</button></div>
            </div>
          </div>

          <div class="sec">
            <div class="lbl">假卡礼物码（id + 月份）</div>
            <div class="row">
              <input id="fid" inputmode="numeric" placeholder="id（1..1e11）" value="1" />
              <input id="fmonth" inputmode="numeric" placeholder="月" value="1" style="max-width:72px" />
              <button id="gen-fake" class="primary">生成</button>
            </div>
            <div class="row">
              <input id="fvariant" inputmode="numeric" placeholder="变体 0" value="0" style="max-width:96px" />
              <input id="fmilestone" inputmode="numeric" placeholder="目标 0" value="0" style="max-width:96px" />
              <button id="fill-id">用预览填回</button>
            </div>
            <div class="chips">
              <button class="chip" data-tier="SSP">随机 SSP</button>
              <button class="chip" data-tier="SP">随机 SP</button>
              <button class="chip" data-tier="UR">随机 UR</button>
              <button class="chip" data-tier="SSR">随机 SSR</button>
              <button class="chip" data-tier="SR">随机 SR</button>
              <button class="chip" data-tier="R">随机 R</button>
              <button class="chip" data-tier="UC">随机 UC</button>
              <button class="chip" data-tier="N">随机 N</button>
            </div>
            <div class="pv" id="pv"></div>
            <div class="out" id="out-fake">
              <textarea id="code-fake" readonly spellcheck="false"></textarea>
              <div class="row"><button id="copy-fake">复制</button></div>
            </div>
            <div class="hint">稀有度由 id 的粉丝曲线决定；月份必须在生涯月数内（1..132），否则这张卡会被存档校验丢掉。</div>
          </div>

          <div class="sec">
            <div class="lbl">从 B 站造真卡（写入图鉴）</div>
            <div class="row">
              <input id="mk-mid" inputmode="numeric" placeholder="mid，可逗号分隔" />
              <button id="mk-build" class="primary">查询并写入</button>
            </div>
            <div class="row">
              <input id="mk-group" placeholder="企划 / 团体（可空，B 站拿不到）" />
              <button id="mk-preview">只查询</button>
            </div>
            <div class="pv" id="mk-pv"></div>
            <div class="out" id="mk-out">
              <textarea id="mk-log" readonly spellcheck="false"></textarea>
            </div>
            <div class="hint">
              走 <code>/x/web-interface/card</code>（昵称/头像/粉丝/投稿数）+
              <code>getRoomInfoOld</code>（直播间）+ <code>guardTab/topListNew</code>（大航海），
              全部不需要 Cookie。写入只追加 collection，已拥有的按 <code>b&lt;uid&gt;</code> 跳过；
              tier 按「粉丝 + 1000 × 大航海」算。
            </div>
          </div>

          <div class="sec">
            <div class="lbl">图鉴删除（collection）</div>
            <div class="row">
              <input id="dex-q" placeholder="搜索 昵称 / uid / id / 稀有度" />
              <button id="dex-refresh">刷新</button>
            </div>
            <div class="stat"><span>图鉴</span><span id="dex-sum">—</span></div>
            <div class="dex" id="dex-list"></div>
            <div class="hint">
              只删 <code>collection</code> 里的卡，并同步从 <code>favorites</code> 移除；
              不碰库存、pending 和其它字段。删除立即写档，游戏界面会跟着刷新。
            </div>
          </div>
        </div>
      </div>`;

    (document.body || document.documentElement).appendChild(host);

    const $ = (sel) => root.querySelector(sel);
    const fab = $('.fab');
    const panel = $('.panel');

    const open = (v) => {
      panel.classList.toggle('open', v);
      if (v) {
        renderDex();
        renderOne();
      }
    };
    fab.addEventListener('click', () => open(!panel.classList.contains('open')));
    $('.x').addEventListener('click', () => open(false));

    /* ---- 状态 ---- */
    const renderStat = () => {
      const save = readSave();
      const el = $('#stat-gift');
      if (!save) {
        el.textContent = '无存档';
        el.classList.add('warn');
        return;
      }
      el.classList.remove('warn');
      el.textContent = `今日 ${giftToday(save)}/3 · 等级 ${save.level ?? '?'}`;
    };

    const fmtPack = (id) => {
      const p = parsePackId(id);
      return p ? `${p.kind}×${p.size}` : id;
    };

    const renderOne = () => {
      const save = readSave();
      const inv = $('#stat-inv');
      const mkt = $('#stat-market');
      if (!save) {
        inv.textContent = '无存档';
        mkt.textContent = '—';
        return;
      }
      const entries = packEntries(save);
      inv.textContent = entries.length
        ? entries.map(([id, n]) => `${fmtPack(id)} ×${n}`).join(' · ')
        : '空';
      const m = save.market || {};
      const left = Math.max(0, (m.slot + 1) * 9e5 - Date.now());
      const basicLeft = Math.max(0, (m.basicAt || 0) - Date.now());
      const mins = (ms) => (ms <= 0 ? '就绪' : Math.ceil(ms / 60000) + ' 分');
      mkt.textContent = `轮换 ${mins(left)} · 免费包 ${mins(basicLeft)} · 已领 ${(m.claimed || []).length}/6`;
    };

    $('#refresh').addEventListener('click', () => {
      renderStat();
      renderOne();
      renderDex();
    });

    $('#reset-gift').addEventListener('click', () => {
      try {
        patchSave({ giftDay: -1, giftCount: 0 }, { cards: false });
        renderStat();
        toast('已重置今日兑换次数');
      } catch (e) {
        toast(String(e.message || e), true);
      }
    });

    /* ---- 一键操作 ---- */
    const onePv = $('#one-pv');
    const say = (msg) => {
      onePv.textContent = msg;
    };

    $('#open-all').addEventListener('click', async () => {
      const btn = $('#open-all');
      if (btn.disabled) return;
      const save = readSave();
      const entries = packEntries(save);
      if (!entries.length) return toast('仓库里没有卡包', true);
      const total = entries.reduce((n, [, c]) => n + c, 0);
      const label = entries.map(([id, n]) => `${fmtPack(id)}×${n}`).join('、');
      if (!window.confirm(`连开 ${total} 个卡包？\n${label}\n\n会用游戏原本的权重抽卡；真卡包需要联网取主播名单。`)) {
        return;
      }
      btn.disabled = true;
      btn.textContent = '连开中…';
      say('准备中…');
      try {
        const r = await openAllPacks(say);
        const bar = Object.entries(r.tierBar)
          .sort((a, b) => TIER_ORDER.indexOf(b[0]) - TIER_ORDER.indexOf(a[0]))
          .map(([t, n]) => `${t}×${n}`)
          .join(' ');
        say(
          `开了 ${r.packs} 包 · 新增 ${r.cards} 张` +
            (bar ? ` · ${bar}` : '') +
            (r.skipped ? ` · 跳过 ${r.skipped}` : '') +
            (r.rosterErr ? ` · 名单失败：${r.rosterErr}` : r.roster ? ` · 名单 ${r.roster} 位` : '')
        );
        toast(`连开完成：${r.packs} 包 / ${r.cards} 张`);
      } catch (e) {
        say('失败：' + String(e.message || e));
        toast(String(e.message || e), true);
      } finally {
        btn.disabled = false;
        btn.textContent = '连开全部包';
        renderStat();
        renderOne();
        renderDex();
      }
    });

    $('#del-fake').addEventListener('click', () => {
      try {
        const save = readSave();
        if (!save) throw new Error('还没有存档，先在游戏里开个包');
        if (save.pending) throw new Error('有没翻完的卡包，先开完再删');
        const fakes = (save.collection || []).filter((c) => c.kind === 'fake').length;
        if (!fakes) return toast('图鉴里没有虚构主播');
        if (!window.confirm(`删除图鉴里全部 ${fakes} 张虚构主播卡？\n（真卡、库存和其它字段不动，不可撤销）`)) {
          return;
        }
        const n = deleteAllFake();
        say(`已删除 ${n} 张虚构主播`);
        renderStat();
        renderOne();
        renderDex();
        toast(`已删除 ${n} 张虚构主播`);
      } catch (e) {
        toast(String(e.message || e), true);
      }
    });

    $('#reset-market').addEventListener('click', () => {
      try {
        resetMarket();
        renderOne();
        toast('市场 CD 已重置，等页面刷新一轮就是新货');
      } catch (e) {
        toast(String(e.message || e), true);
      }
    });

    $('#restore-bak').addEventListener('click', () => {
      try {
        if (!window.confirm('用上一份备份覆盖当前存档？\n（当前存档会再被留成一份备份）')) return;
        restoreBackup();
        renderStat();
        renderOne();
        renderDex();
        toast('已恢复上次备份');
      } catch (e) {
        toast(String(e.message || e), true);
      }
    });

    /* ---- 提示条 ---- */
    let toastEl = null;
    let toastTimer = 0;
    function toast(msg, isErr) {
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.style.cssText =
          'position:fixed;right:18px;bottom:78px;max-width:336px;padding:8px 10px;border-radius:12px;' +
          'font:12.5px/1.4 inherit;z-index:2147483001;color:#1b1726;background:#c4b7ff;box-shadow:0 10px 30px rgba(0,0,0,.45)';
        document.body.appendChild(toastEl);
      }
      toastEl.textContent = msg;
      toastEl.style.background = isErr ? '#ff9fe0' : '#c4b7ff';
      toastEl.style.opacity = '1';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastEl.style.opacity = '0';
        toastEl.style.transition = 'opacity .3s ease';
      }, 1800);
    }

    /* ---- 复制 ---- */
    async function copy(text, label) {
      try {
        await navigator.clipboard.writeText(text);
        toast((label || '已复制') + '：' + (text.length > 28 ? text.slice(0, 26) + '…' : text));
      } catch {
        toast('复制失败，请手动选中', true);
      }
    }

    /* ---- 输入解析 ---- */
    function parseUidList(text) {
      const out = [];
      for (const tok of String(text).split(/[\s,;]+/)) {
        const t = tok.trim().replace(/^["']|["']$/g, '');
        if (!t) continue;
        let m = /(?:mid|uid)\s*[=:]\s*(\d+)/i.exec(t);
        if (!m) m = /space\.bilibili\.com\/(\d+)/i.exec(t);
        if (!m) m = /^(\d+)$/.exec(t);
        if (!m) throw new Error('看不懂的输入：' + t);
        out.push(Number(m[1]));
      }
      if (!out.length) throw new Error('先填一个 uid / mid');
      return out;
    }

    /* ---- 真卡 ---- */
    $('#gen-real').addEventListener('click', () => {
      try {
        const uids = parseUidList($('#uid').value);
        const lines = uids.map((uid) => {
          const code = codeForUid(uid);
          const back = decodeCode(code);
          if (back.uid !== uid) throw new Error('自检失败');
          return uid + '\t' + code;
        });
        $('#code-real').value = lines.join('\n');
        $('#out-real').classList.add('show');
        $('#uid').value = uids.join(', ');
      } catch (e) {
        toast(String(e.message || e), true);
      }
    });
    $('#copy-real').addEventListener('click', () =>
      copy(
        $('#code-real').value
          .split('\n')
          .map((l) => l.split('\t')[1] || l)
          .join('\n'),
        '已复制 ' + $('#code-real').value.split('\n').length + ' 个码'
      )
    );
    $('#uid').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('#gen-real').click();
    });

    /* ---- 假卡 ---- */
    const preview = () => {
      const el = $('#pv');
      const id = Number($('#fid').value);
      const month = Number($('#fmonth').value);
      if (!Number.isSafeInteger(id) || id < 1 || id > 1e11 || !Number.isSafeInteger(month) || month < 1) {
        el.textContent = '';
        return null;
      }
      const x = sX(id);
      const peak = sH(sQ(id));
      const f = followers(id, month);
      const tier = tierOf(f);
      const ok = month <= x.career;
      el.innerHTML =
        `粉丝 <b>${f.toLocaleString()}</b> · <b>${tier}</b> · 峰值 ${peak.toLocaleString()} · 生涯 ${x.career} 个月` +
        (ok ? '' : ' · <span class="warn">月份超过生涯，会被丢弃</span>');
      return { id, month, tier, ok };
    };
    ['#fid', '#fmonth'].forEach((sel) => $(sel).addEventListener('input', preview));

    $('#gen-fake').addEventListener('click', () => {
      try {
        const p = preview();
        if (!p) throw new Error('id / 月份 不合法');
        const nv = Number($('#fvariant').value) || 0;
        const ms = Number($('#fmilestone').value) || 0;
        if (nv < 0 || nv > 4096 + 14 - 1) throw new Error('变体 0..4109（4096 + 名字池 14 - 1）');
        if (ms < 0 || ms > 143) throw new Error('目标 0..143');
        const code = codeForFake(p.id, p.month, nv, ms);
        const back = decodeCode(code);
        if (back.id !== p.id || back.month !== p.month) throw new Error('自检失败');
        $('#code-fake').value = code;
        $('#out-fake').classList.add('show');
        if (!p.ok) toast('这张卡月份超过生涯，兑换时会被丢弃', true);
      } catch (e) {
        toast(String(e.message || e), true);
      }
    });
    $('#copy-fake').addEventListener('click', () => copy($('#code-fake').value, '已复制'));

    $('#fill-id').addEventListener('click', () => {
      const p = preview();
      if (!p) return toast('先填 id / 月份', true);
      $('#fid').value = String(p.id);
      $('#fmonth').value = String(p.month);
      toast('已按当前预览填回');
    });

    root.querySelectorAll('[data-tier]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tier = btn.dataset.tier;
        const found = findFake(tier);
        if (!found) return toast('没找到合适的 id，再点一次', true);
        $('#fid').value = String(found.id);
        $('#fmonth').value = String(found.month);
        const p = preview();
        toast(`${tier}：id=${found.id} 月=${found.month}` + (p ? ` · 粉丝 ${p.tier}` : ''));
      });
    });

    /* ---- B 站造真卡 ---- */
    async function buildRealCards(write) {
      let uids;
      try {
        uids = parseUidList($('#mk-mid').value);
      } catch (e) {
        return toast(String(e.message || e), true);
      }
      const group = $('#mk-group').value.trim();
      const log = $('#mk-log');
      log.value = '';
      $('#mk-out').classList.add('show');
      $('#mk-mid').value = uids.join(', ');

      const cards = [];
      let fail = 0;
      for (const uid of uids) {
        log.value += `查询 ${uid} …\n`;
        try {
          const card = await fetchRealCard(uid, group);
          cards.push(card);
          log.value +=
            `${card.name}\t${uid}\t${card.tier}\t粉丝 ${card.followers}` +
            `\t大航海 ${card.guards}\t投稿 ${card.videos}\t房间 ${card.room}\n`;
        } catch (e) {
          fail++;
          log.value += `${uid}\t失败：${e.message || e}\n`;
        }
      }
      const tierCount = {};
      for (const c of cards) tierCount[c.tier] = (tierCount[c.tier] || 0) + 1;
      $('#mk-pv').textContent =
        `查询成功 ${cards.length} · 失败 ${fail}` +
        (cards.length ? ' · ' + Object.entries(tierCount).map(([k, v]) => `${k}×${v}`).join(' ') : '');

      if (!write) return;
      if (!cards.length) return toast('没有可写入的卡', true);
      try {
        const r = appendCards(cards);
        log.value += `\n写入完成：新增 ${r.added}，已存在 ${r.skipped}，图鉴共 ${r.total}\n`;
        toast(`已写入 ${r.added} 张真卡`);
        renderStat();
        renderDex();
      } catch (e) {
        toast(String(e.message || e), true);
      }
    }
    $('#mk-build').addEventListener('click', () => buildRealCards(true));
    $('#mk-preview').addEventListener('click', () => buildRealCards(false));
    $('#mk-mid').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') buildRealCards(true);
    });

    /* ---- 图鉴删除 ---- */
    function shortLabel(c) {
      if (c.kind === 'real') return (c.name || 'uid ' + c.uid) + ' · uid ' + c.uid;
      return '#' + c.id + ' · ' + c.month + ' 月';
    }

    function renderDex() {
      const list = $('#dex-list');
      const sum = $('#dex-sum');
      list.textContent = '';
      const save = readSave();
      if (!save) {
        sum.textContent = '无存档';
        return;
      }
      const all = (Array.isArray(save.collection) ? save.collection : [])
        .map((c) => ({ c, key: cardKeyOf(c), tier: tierOfCard(c) }))
        .sort(
          (a, b) =>
            TIER_ORDER.indexOf(b.tier) - TIER_ORDER.indexOf(a.tier) ||
            shortLabel(a.c).localeCompare(shortLabel(b.c), 'zh-Hans-CN')
        );
      const fakeCount = all.filter((r) => r.c.kind === 'fake').length;
      const q = $('#dex-q').value.trim().toLowerCase();
      const rows = q
        ? all.filter((r) =>
            [r.key, r.tier, shortLabel(r.c), r.c.kind, String(r.c.uid ?? ''), String(r.c.id ?? '')]
              .join(' ')
              .toLowerCase()
              .includes(q)
          )
        : all;
      sum.textContent =
        `${all.length} 张 · 真卡 ${all.length - fakeCount} / 虚构 ${fakeCount}` +
        (q ? ` · 匹配 ${rows.length}` : '');
      if (!rows.length) {
        const empty = document.createElement('div');
        empty.className = 'dexempty';
        empty.textContent = all.length ? '没有匹配的卡' : '图鉴还是空的';
        list.appendChild(empty);
        return;
      }
      const LIMIT = 300;
      for (const r of rows.slice(0, LIMIT)) {
        const row = document.createElement('div');
        row.className = 'dexrow';
        const t = document.createElement('span');
        t.className = 't';
        t.textContent = r.tier;
        const n = document.createElement('span');
        n.className = 'n';
        n.textContent = shortLabel(r.c);
        n.title = n.textContent;
        const k = document.createElement('span');
        k.className = 'k';
        k.textContent = r.key;
        const b = document.createElement('button');
        b.className = 'del';
        b.textContent = '删除';
        b.dataset.key = r.key;
        row.append(t, n, k, b);
        list.appendChild(row);
      }
      if (rows.length > LIMIT) {
        const more = document.createElement('div');
        more.className = 'dexempty';
        more.textContent = `还有 ${rows.length - LIMIT} 张，输入关键字继续筛`;
        list.appendChild(more);
      }
    }

    $('#dex-q').addEventListener('input', renderDex);
    $('#dex-refresh').addEventListener('click', renderDex);
    $('#dex-list').addEventListener('click', (e) => {
      const btn = e.target.closest('button.del');
      if (!btn) return;
      const key = btn.dataset.key;
      const save = readSave();
      const card = (Array.isArray(save?.collection) ? save.collection : []).find(
        (c) => cardKeyOf(c) === key
      );
      const label = card ? shortLabel(card) : key;
      if (!window.confirm(`删除「${label}」（${key}）？\n只从图鉴移除，不可撤销。`)) return;
      try {
        const n = deleteCards([key]);
        renderDex();
        renderStat();
        renderOne();
        toast(n ? '已删除 1 张' : '没找到这张卡', !n);
      } catch (err) {
        toast(String(err.message || err), true);
      }
    });

    renderStat();
    renderOne();
    renderDex();
    // 页面每次开包/兑换都会改存档，顺手刷新一下状态栏
    setInterval(() => {
      if (panel.classList.contains('open')) {
        renderStat();
        renderOne();
      }
    }, 2000);

    return { open };
  }

  const boot = () => {
    if (document.getElementById('vt-100b-toolkit')) return;
    try {
      build();
    } catch (e) {
      console.error('[100B toolkit]', e);
    }
  };

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(boot, 400);
  } else {
    window.addEventListener('DOMContentLoaded', () => setTimeout(boot, 400), { once: true });
  }
})();
