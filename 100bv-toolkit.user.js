// ==UserScript==
// @name         100B VTubers 工具箱（礼物码 / 造卡 / 图鉴）
// @name:zh-CN   100B VTubers 工具箱（礼物码 / 造卡 / 图鉴）
// @namespace    https://github.com/yandujun363/laplace-100bv-tool
// @version      1.2.1
// @description  在 laplace.live/100bv 页面右下角加一个面板：按 B 站 mid 生成真卡礼物码、按 id+月份生成假卡礼物码（含稀有度预览/随机档位）、用 B 站接口造真卡并写入图鉴、按图鉴删卡、一键重置每日兑换次数。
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
// @noframes
// ==/UserScript==

/*
 * 算法来源：对 https://laplace.live/100bv 前端 bundle 的静态分析
 *   2026-12 版：chunk_166e2itcmc_t-.js（存档/开包/礼物码） +
 *               chunk_2s4jdc1nsotq6.js（卡片生成/稀有度/包池）
 *
 * 礼物码格式（未变）
 *   V1.<base64url(XOR(payload))>.<FNV-1a32(payload) 的 base36>
 *   真卡 payload：b.<base36(uid)>              uid 就是 B 站 mid
 *   假卡 payload：f.<id>.<month>.<nameVariant>.<milestone>（都是 base36）
 *   XOR 掩码：第 i 个字符 ^ ((153 + 29*i) % 256)，自逆
 *
 * 稀有度（2026-12 起从 5 档扩到 9 档）
 *   N < UC < R < SR < SSR < UR < SP < SSP < SEC
 *   阈值：100 / 1e3 / 1e4 / 1e5 / 5e5 / 1e6 / 2e6 粉丝；
 *   SEC 只属于特殊 uid 0xC691A00E00A17（ハイルラプラス），不是粉丝档。
 *
 * 存档
 *   localStorage["laplace:100bv:v1"]，兑换计数是 giftDay(UTC 天序号) / giftCount(0..3)。
 *   写档一律「读当前档 → 合并要改的字段 → 整包写回 → 派发 StorageEvent」，
 *   不做局部覆盖，避免 zod 校验失败把整档打回默认。
 *
 * 造卡（B 站接口，均无需 Cookie）
 *   https://api.bilibili.com/x/web-interface/card?mid=        昵称/头像/粉丝/投稿数
 *   https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld   mid -> 直播间号
 *   https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topListNew
 *                                                             大航海人数 info.num
 *   企划（group）B 站拿不到：留空，或由面板里的输入框统一填写。
 *   真卡只写 collection；tier 会被游戏按 followers 重算，所以填什么都以粉丝数为准。
 */
(function () {
  'use strict';

  const SAVE_KEY = 'laplace:100bv:v1';
  const LEGACY_KEY = 'laplace:100bvtubers:v1';
  // 油猴沙箱里 window 是代理，StorageEvent 要派发到页面自己的 window 才有人听
  const PAGE = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;

  // 排名 <-> id 双射：sQ(id) = 1 + (id-1)*65537 mod 1e11，其模逆是 32810473473
  const SPACE = 100000000000n;
  const INV = 32810473473n;

  // 各稀有度在 1e11 排名空间里的区间（对应 bundle 的 sN，由粉丝阈值反推）
  //   阈值：N 0 / UC 100 / R 1e3 / SR 1e4 / SSR 1e5 / UR 5e5 / SP 1e6 / SSP 2e6
  //   SEC 是特殊 uid 专属，不在生成区间里
  const TIER_ORDER = ['N', 'UC', 'R', 'SR', 'SSR', 'UR', 'SP', 'SSP', 'SEC'];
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

  // sV(id, salt) → [0,1)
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

  // sX(id) → 出道月 / 生涯月数 / rise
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

  // 粉丝 -> 稀有度（对应 bundle 的 sv；SEC 另由特殊 uid 强制）
  const tierOf = (f) =>
    f >= 2e6 ? 'SSP' : f >= 1e6 ? 'SP' : f >= 5e5 ? 'UR' : f >= 1e5 ? 'SSR' :
    f >= 1e4 ? 'SR' : f >= 1e3 ? 'R' : f >= 100 ? 'UC' : 'N';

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

  /* ------------------------------------------------------------------ 存档读写 */

  const todayIndex = () => {
    const d = new Date();
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5);
  };

  function readSave() {
    const raw = localStorage.getItem(SAVE_KEY) || localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  // 只改传入的字段，其余原样写回；写完全局广播一次 storage 事件，让页面 store 重新读档
  function patchSave(patch) {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    const next = Object.assign({}, cur, patch);
    localStorage.setItem(SAVE_KEY, JSON.stringify(next));
    // 沙箱 window 与页面 window 都派发一次，兼容不同油猴实现的代理行为
    const payload = JSON.stringify(next);
    for (const target of [PAGE, window]) {
      try {
        target.dispatchEvent(new StorageEvent('storage', { key: SAVE_KEY, newValue: payload }));
      } catch {
        /* 老浏览器兜底：调用方可以刷新 */
      }
    }
    return next;
  }

  const giftToday = (save) => (save && save.giftDay === todayIndex() ? save.giftCount || 0 : 0);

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

    const followers = toInt(d.follower != null ? d.follower : c.fans);
    return {
      kind: 'real',
      uid: mid,
      name,
      face: facePathOf(c.face),
      followers,
      guards,
      videos: toInt(d.archive_count),
      group: String(group || '').trim().slice(0, 120),
      room,
      tier: tierOf(followers),
    };
  }

  const cardKeyOf = (c) => (c.kind === 'real' ? 'b' + c.uid : c.id + ':' + c.month);

  // 只往 collection 追加，已存在的按 lz 跳过；其余字段原样写回
  function appendCards(cards) {
    const cur = readSave();
    if (!cur) throw new Error('还没有存档，先在游戏里开个包');
    const col = Array.isArray(cur.collection) ? cur.collection.slice() : [];
    const have = new Set(col.map(cardKeyOf));
    const added = [];
    let skipped = 0;
    for (const c of cards) {
      const k = cardKeyOf(c);
      if (have.has(k)) {
        skipped++;
        continue;
      }
      have.add(k);
      col.push(c);
      added.push(c);
    }
    if (added.length) patchSave({ collection: col });
    return { added: added.length, skipped, total: col.length };
  }

  // SEC 只属于这张特殊卡，普通真卡按粉丝数算
  const SEC_UID = 0xC691A00E00A17;
  const tierOfCard = (c) =>
    c.kind === 'real'
      ? (c.uid === SEC_UID ? 'SEC' : tierOf(c.followers))
      : tierOf(followers(c.id, c.month));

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
  position: fixed; right: 18px; bottom: 78px; width: 452px; max-width: calc(100vw - 32px);
  max-height: min(88vh, 960px); overflow: auto;
  background: var(--panel); color: var(--fg);
  border: 1px solid var(--rim); border-radius: 20px;
  box-shadow: 0 18px 48px rgba(0,0,0,.5);
  padding: 16px 16px 14px;
  display: none;
}
.panel.open{ display: block }
.head{ display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px }
.title{ font-family: "Barlow Condensed", ui-sans-serif, system-ui, sans-serif;
  font-size: 17px; font-weight: 600; letter-spacing: .02em; display:flex; align-items:baseline; gap:6px }
.title small{ font-size: 11px; font-weight: 500; opacity: .55; letter-spacing: 0 }
.x{ cursor:pointer; border:0; background:transparent; color:var(--fg); opacity:.6; font-size:16px; line-height:1; padding:4px 6px; border-radius:8px }
.x:hover{ opacity:1; background: var(--soft) }
.sec{ border-top: 1px solid var(--rim); padding-top: 10px; margin-top: 10px }
.sec:first-of-type{ border-top: 0; padding-top: 0; margin-top: 0 }
.lbl{ font-size: 11px; letter-spacing: .08em; text-transform: uppercase; opacity: .55; margin-bottom: 6px }
.row{ display:flex; gap:6px; align-items:center }
.row + .row{ margin-top: 6px }
input, textarea{
  flex: 1 1 auto; min-width: 0; width: 100%;
  background: var(--soft); color: var(--fg);
  border: 1px solid var(--rim); border-radius: 10px;
  padding: 6px 8px; font: inherit; font-variant-numeric: tabular-nums;
  outline: none;
}
input:focus, textarea:focus{ border-color: color-mix(in oklab, var(--accent) 65%, var(--rim)) }
textarea{ resize: vertical; min-height: 56px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px }
button{
  cursor: pointer; font: inherit; color: var(--fg);
  background: var(--soft); border: 1px solid var(--rim); border-radius: 10px;
  padding: 6px 10px; white-space: nowrap; transition: background .12s ease, border-color .12s ease;
}
button:hover{ background: color-mix(in oklab, var(--fg) 13%, var(--bg)) }
button:active{ transform: translateY(.5px) }
button.primary{ background: color-mix(in oklab, var(--accent) 78%, var(--bg)); color:#1b1726; border-color: color-mix(in oklab, var(--accent) 55%, var(--bg)); font-weight: 600 }
button.primary:hover{ filter: brightness(1.05) }
.chips{ display:flex; flex-wrap:wrap; gap:6px; margin-top:6px }
.chip{ padding: 3px 8px; font-size: 12px; border-radius: 999px }
.stat{ display:flex; align-items:center; justify-content:space-between; gap:8px; font-variant-numeric: tabular-nums }
.stat b{ font-weight:650 }
.hint{ font-size: 11px; opacity: .5; margin-top: 6px; line-height: 1.45 }
.pv{ font-size: 11.5px; opacity: .78; margin-top: 4px; min-height: 0 }
.out{ margin-top: 6px; display:none }
.out.show{ display:block }
.warn{ color:#ffc861 }
.dex{
  margin-top: 8px; max-height: 260px; overflow: auto;
  border: 1px solid var(--rim); border-radius: 12px;
  background: color-mix(in oklab, var(--bg) 90%, var(--fg));
}
.dexrow{
  display: flex; align-items: center; gap: 8px;
  padding: 6px 9px; border-bottom: 1px solid color-mix(in oklab, var(--rim) 60%, transparent);
  font-size: 12.5px;
}
.dexrow:last-child{ border-bottom: 0 }
.dexrow .t{ flex: 0 0 42px; font-weight: 650; opacity: .85 }
.dexrow .n{ flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.dexrow .k{ flex: 0 0 auto; opacity: .45; font-size: 11px; font-variant-numeric: tabular-nums }
.dexrow button{ padding: 3px 8px; font-size: 11.5px; border-radius: 8px }
.dexrow button.del{ color: #ff9fe0; border-color: color-mix(in oklab, #ff9fe0 38%, var(--rim)) }
.dexempty{ padding: 10px; opacity: .5; font-size: 12px }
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
            <div class="title">100B 工具箱<small>礼物码 · 造卡 · 图鉴</small></div>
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
            <div class="hint">稀有度由 id 的粉丝曲线决定；月份必须在生涯月数内，否则这张卡会被存档校验丢掉。</div>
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
              全部不需要 Cookie。写入只追加 collection，已拥有的按 <code>b&lt;uid&gt;</code> 跳过。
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
              不碰库存、pending 和其它字段。删除立即写档，游戏界面没刷新就 F5。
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
      if (v) renderDex();
    };
    fab.addEventListener('click', () => open(!panel.classList.contains('open')));
    $('.x').addEventListener('click', () => open(false));

    /* ---- 状态 / 重置 ---- */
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

    $('#refresh').addEventListener('click', renderStat);

    $('#reset-gift').addEventListener('click', () => {
      try {
        patchSave({ giftDay: -1, giftCount: 0 });
        renderStat();
        toast('已重置今日兑换次数');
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
        if (nv < 0 || nv > 4096 + 13) throw new Error('变体 0..4109（4096 + 名字池 14 - 1）');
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

    // 只动 collection / favorites，其余字段原样保留
    function deleteCards(keys) {
      const cur = readSave();
      if (!cur) throw new Error('还没有存档，先在游戏里开个包');
      const drop = new Set(keys);
      const col = Array.isArray(cur.collection) ? cur.collection : [];
      const kept = col.filter((c) => !drop.has(cardKeyOf(c)));
      if (kept.length === col.length) return 0;
      const favs = (Array.isArray(cur.favorites) ? cur.favorites : []).filter((k) => !drop.has(k));
      patchSave({ collection: kept, favorites: favs });
      return col.length - kept.length;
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
      const q = $('#dex-q').value.trim().toLowerCase();
      const rows = q
        ? all.filter((r) =>
            [r.key, r.tier, shortLabel(r.c), r.c.kind, String(r.c.uid ?? ''), String(r.c.id ?? '')]
              .join(' ')
              .toLowerCase()
              .includes(q)
          )
        : all;
      sum.textContent = `${all.length} 张` + (q ? ` · 匹配 ${rows.length}` : '');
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
        toast(n ? '已删除 1 张' : '没找到这张卡', !n);
      } catch (err) {
        toast(String(err.message || err), true);
      }
    });

    renderStat();
    renderDex();
    // 页面每次开包/兑换都会改存档，顺手刷新一下状态栏
    setInterval(() => {
      if (panel.classList.contains('open')) {
        renderStat();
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
