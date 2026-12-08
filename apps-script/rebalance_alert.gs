// ============================================================
//  리밸런싱 필요 알림 — 디스코드 웹훅
//  Code.gs 와 같은 프로젝트의 별도 파일. 저장된 state(구글시트)를 읽기만 하고 쓰지 않는다.
//
//  매일(평일) 아침, 리밸런싱 그룹마다 "수량 × 지금 시세"(수량이 없으면 저장된 금액)로 현재 비중을 계산해
//  앱의 「리밸런싱 필요」와 같은 기준으로 판단한다. 그룹이 새로 '필요'가 되면 디스코드로 알림.
//  계속 '필요' 상태면 7일마다 한 번 다시 알림. 기준 안으로 돌아오면 조용히 기록만.
//
//  설치 (1회):
//   1) 디스코드: 알림 받을 서버 → 채널 설정(톱니) → 연동 → 웹후크 → 새 웹후크 → 「웹후크 URL 복사」
//   2) Apps Script 편집기 → 왼쪽 ⚙ 프로젝트 설정 → 맨 아래 「스크립트 속성」 → 속성 추가
//        속성: DISCORD_WEBHOOK_URL   값: 복사한 URL   → 저장
//      (URL 은 채팅·코드·시트에 붙여넣지 말 것 — 아는 사람은 누구나 그 채널에 글을 쓸 수 있음)
//   3) 편집기 함수 목록에서 setupRebalanceAlert 선택 → 실행 (권한 승인) → 디스코드에 지금 상태가 한 번 옴
//
//  앱 로직과 맞춰야 하는 함수: index.html 의 unitHoldings / buildRebModel / rebSignal / tickerParts /
//  tickerRiskShare / groupAssetTargets / lookThroughAssets. 그쪽 판단 기준을 바꾸면 여기도 같이 바꿀 것.
// ============================================================

const REB_ALERT_PROP   = 'REB_ALERT_STATE';      // 스크립트 속성: { 그룹id: { state, sentAt } }
const REB_WEBHOOK_PROP = 'DISCORD_WEBHOOK_URL';
const REB_REPEAT_DAYS  = 7;
const REB_APP_URL      = 'https://tj-kang333.github.io/portfolio-manager/';
const REB_MANUAL_KEY   = '_수동월말잔고';
const REB_DEFAULTS_GS  = { mode: 'full', tradeBand: 0.5, trigLevel: 'asset', trigAbs: 5, trigRel: 30, trigMonths: 0,
                           refGroup: '', riskCap: 0, riskAlert: 70 };

function setupRebalanceAlert() {
  if (!_rebWebhook()) throw new Error('스크립트 속성에 DISCORD_WEBHOOK_URL 을 먼저 넣어 주세요 (파일 맨 위 설명 참고)');
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkRebalanceAlert')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkRebalanceAlert').timeBased().everyDays(1).atHour(8).create(); // 매일 8~9시 (Asia/Seoul)
  testRebalanceAlert();
}

// 편집기에서 실행: 지금 상태를 그대로 디스코드로 보냄 (기록은 바꾸지 않음)
function testRebalanceAlert() {
  const res = evaluateRebalance_();
  const lines = res.groups.map(g => `${g.state === 'need' ? '🔴' : g.state === 'ok' ? '🟢' : '⚪'} **${g.name}** — ` +
    (g.state === 'need' ? '리밸런싱 필요' : g.state === 'ok' ? '기준 안' : (g.reasons[0] || '판단 안 함')));
  const msg = '🔔 리밸런싱 알림 연결 확인\n' + (lines.join('\n') || '리밸런싱 그룹이 없어요') +
    `\n시세 반영 ${res.priced}/${res.codes}종목 · 매일 아침 확인해서 새로 '필요'가 되면 알려드려요.\n${REB_APP_URL}`;
  sendDiscord_(msg);
  Logger.log(msg);
}

// 트리거가 매일 실행
function checkRebalanceAlert() {
  const day = Number(Utilities.formatDate(new Date(), 'Asia/Seoul', 'u')); // 1=월 … 7=일
  if (day >= 6) return; // 주말엔 시세가 안 바뀜
  const res = evaluateRebalance_();
  const props = PropertiesService.getScriptProperties();
  let prev = {};
  try { prev = JSON.parse(props.getProperty(REB_ALERT_PROP) || '{}'); } catch (e) {}
  const now = Date.now();
  const next = {};
  const toSend = [];
  res.groups.forEach(g => {
    const p = prev[g.id] || {};
    const n = { state: g.state, sentAt: p.sentAt || 0 };
    if (g.state === 'need') {
      const isNew = p.state !== 'need';
      const stale = now - (p.sentAt || 0) > REB_REPEAT_DAYS * 864e5;
      if (isNew || stale) { toSend.push({ g, isNew }); n.sentAt = now; }
    } else n.sentAt = 0;
    next[g.id] = n;
  });
  if (toSend.length) {
    const parts = toSend.map(({ g, isNew }) => `🔴 **${g.name}** ${isNew ? '— 리밸런싱이 필요해졌어요' : `— 아직 리밸런싱 필요 (계속 필요하면 ${REB_REPEAT_DAYS}일마다 다시 알려드려요)`}\n` +
      g.reasons.slice(0, 5).map(r => '• ' + r).join('\n'));
    sendDiscord_('📊 리밸런싱 알림\n' + parts.join('\n\n') + `\n\n시세 반영 ${res.priced}/${res.codes}종목 · ${REB_APP_URL}`);
  }
  props.setProperty(REB_ALERT_PROP, JSON.stringify(next));
}

function _rebWebhook() { return PropertiesService.getScriptProperties().getProperty(REB_WEBHOOK_PROP); }

function sendDiscord_(text) {
  const url = _rebWebhook();
  if (!url) throw new Error('DISCORD_WEBHOOK_URL 스크립트 속성이 없어요');
  const chunks = [];
  for (let s = String(text); s.length; s = s.slice(1900)) chunks.push(s.slice(0, 1900)); // 디스코드 한도 2000자
  chunks.forEach(c => {
    const r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ content: c, allowed_mentions: { parse: [] } }), muteHttpExceptions: true });
    if (r.getResponseCode() >= 300) throw new Error('디스코드 전송 실패 ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  });
}

// ── 판단 (앱과 같은 기준) ────────────────────────────────────
// fetchPrices: 테스트용으로 바꿔 끼울 수 있게 인자로 (기본: stocks.gs 의 fetchStockPricesKRW)
function evaluateRebalance_(state, fetchPrices) {
  state = state || loadState();
  fetchPrices = fetchPrices || fetchStockPricesKRW;
  const pf = state && state.portfolios && state.portfolios[0];
  if (!pf) return { groups: [], codes: 0, priced: 0 };
  const assets = state.assets || [];
  const months = state.months || {};
  const mkeys = Object.keys(months).sort();

  const units = (pf.groups || []).map(g => {
    const accts = (state.accounts || []).filter(a => a.portfolioId === pf.id && a.groupId === g.id);
    return { g, h: _rebHoldings(pf, accts.map(a => a.acctNo), months, mkeys) };
  });
  // 수량이 있는 종목만 지금 시세로 (앱도 수량이 없으면 저장된 금액을 씀)
  const codes = new Set();
  units.forEach(u => u.h.forEach(h => { if (h.code && h.qtyTotal > 0) codes.add(h.code); }));
  const prices = codes.size ? (fetchPrices([...codes]) || {}) : {};
  const priced = [...codes].filter(c => prices[c] > 0).length;

  const groups = units.map(u => {
    const st = Object.assign({}, REB_DEFAULTS_GS, (pf.unitSettings || {})[u.g.id] || {});
    const holdings = u.h.map(h => Object.assign(h, { balance: _rebHoldingValue(h, prices[h.code]) }))
      .filter(h => h.balance > 0 || h.qtyTotal > 0);
    holdings.forEach(h => { if (!h.assetId) h.assetId = _rebGuessAsset(h.name, state); });
    const sig = _rebSignal(pf, u.g.id, st, holdings, assets);
    return { id: u.g.id, name: u.g.name, state: sig.state, reasons: sig.reasons };
  });
  return { groups, codes: codes.size, priced };
}

function _rebIsCode(k) {
  const t = String(k || '').toUpperCase();
  return (/^[0-9A-Z]{6}$/.test(t) && /\d/.test(t)) || /^[A-Z]{1,5}(\.[A-Z])?$/.test(String(k || ''));
}

function _rebHoldings(pf, nos, months, mkeys) {
  let month = null;
  for (let i = mkeys.length - 1; i >= 0; i--) {
    const md = months[mkeys[i]] || {};
    if (nos.some(no => md[no] && Object.keys(md[no]).some(k => k !== REB_MANUAL_KEY))) { month = mkeys[i]; break; }
  }
  const sq = t => String(t || '').replace(/\s+/g, '');
  const map = new Map();
  const getH = name => {
    let h = map.get(sq(name));
    if (!h) { h = { name, keys: new Set(), assetId: null, parts: [] }; map.set(sq(name), h); }
    return h;
  };
  if (month) {
    const md = months[month];
    nos.forEach(no => {
      const ad = md[no]; if (!ad) return;
      Object.keys(ad).forEach(k => {
        const it = ad[k];
        if (!it || k === REB_MANUAL_KEY) return;
        const h = getH(String(it.name || k).trim());
        h.keys.add(k);
        if (!h.assetId && it.assetId) h.assetId = it.assetId;
        h.parts.push({ key: k, q: Number(it.qty) || 0, b: Number(it.balance) || 0, p: Number(it.currentPrice) || 0, aq: 0, aa: 0, ap: 0, no });
      });
    });
  }
  nos.forEach(no => {
    const adjs = ((pf.holdAdj || {})[no]) || {};
    Object.keys(adjs).forEach(k => {
      const adj = adjs[k]; if (!adj) return;
      const h = getH(adj.name || k);
      let part = h.parts.find(x => x.no === no && x.key === k);
      if (!part) { part = { key: k, q: 0, b: 0, p: 0, aq: 0, aa: 0, ap: 0, no }; h.parts.push(part); h.keys.add(k); }
      part.aq += Number(adj.qty) || 0; part.aa += Number(adj.amt) || 0; if (adj.price > 0) part.ap = adj.price;
      if (!h.assetId && adj.assetId) h.assetId = adj.assetId;
    });
  });
  const tc = pf.tickerCodes || {};
  return [...map.values()].map(h => {
    let code = null;
    h.parts.forEach(pt => { code = code || (_rebIsCode(pt.key) ? String(pt.key) : (tc[h.name] || tc[sq(h.name)] || null)); });
    h.code = code;
    h.qtyTotal = h.parts.reduce((s, pt) => s + pt.q + pt.aq, 0);
    return h;
  });
}

function _rebHoldingValue(h, live) {
  let total = 0;
  h.parts.forEach(pt => {
    const q = pt.q + pt.aq;
    const unitP = live > 0 ? live : (pt.p || pt.ap);
    let bal;
    if (live > 0 && q > 0) bal = q * live;
    else if (pt.aq && unitP) bal = pt.b + pt.aq * unitP + pt.aa;
    else bal = pt.b + pt.aa;
    total += Math.max(0, bal);
  });
  return total;
}

function _rebGuessAsset(name, state) {
  if (!name) return null;
  if (state.tickerMap && state.tickerMap[name]) return state.tickerMap[name];
  const months = state.months || {};
  for (const m of Object.keys(months)) for (const no of Object.keys(months[m] || {})) {
    const ad = months[m][no] || {};
    for (const k of Object.keys(ad)) { const it = ad[k]; if (it && (it.name === name || k === name) && it.assetId) return it.assetId; }
  }
  return null;
}

function _rebParts(pf, name, assetId) {
  const mix = pf.tickerMix && name ? pf.tickerMix[name] : null;
  if (mix && mix.parts) {
    const ents = Object.keys(mix.parts).map(k => [k, parseFloat(mix.parts[k]) || 0]).filter(e => e[1] > 0);
    const sum = ents.reduce((s, e) => s + e[1], 0);
    if (ents.length > 1 && sum > 0) { const o = {}; ents.forEach(e => { o[e[0]] = e[1] / sum * 100; }); return o; }
  }
  const o = {}; o[assetId || '__unknown'] = 100; return o;
}
function _rebIsRiskyId(assets, id) {
  const a = assets.find(x => x.id === id);
  if (!a) return false;
  if (a.risky !== undefined) return !!a.risky;
  return !/(채권|현금|예금|적금|MMF|RP|국채)/i.test(a.name || '');
}
function _rebRiskShare(pf, name, parts, assets) {
  const des = pf.tickerRisk && name ? pf.tickerRisk[name] : null;
  if (des === 'risky') return 1;
  if (des === 'safe') return 0;
  const mix = pf.tickerMix && name ? pf.tickerMix[name] : null;
  if (mix && mix.safe && Object.keys(parts).length > 1) return 0;
  return Object.keys(parts).reduce((s, a) => s + (_rebIsRiskyId(assets, a) ? parts[a] / 100 : 0), 0);
}
function _rebGroupAssetTargets(pf, gid) {
  const T = {};
  (pf.tickerTargets || []).filter(t => t.groupId === gid).forEach(t => {
    const tg = parseFloat(t.target) || 0; if (!tg) return;
    const parts = _rebParts(pf, t.ticker, t.assetId);
    Object.keys(parts).forEach(a => { T[a] = (T[a] || 0) + tg * parts[a] / 100; });
  });
  return T;
}

function _rebSignal(pf, gid, st, holdings, assets) {
  // 행: 목표 종목(보유와 짝지음) + 목표에 없는 보유 종목
  const used = new Set();
  const rows = [];
  (pf.tickerTargets || []).filter(t => (t.groupId || '__none') === gid).forEach(t => {
    const h = holdings.find(h => !used.has(h) && t.ticker && (h.name === t.ticker || h.keys.has(t.ticker)));
    if (h) used.add(h);
    rows.push({ name: t.ticker || '', target: parseFloat(t.target) || 0, cur: h ? h.balance : 0, assetId: t.assetId || (h && h.assetId) || '' });
  });
  holdings.filter(h => !used.has(h)).forEach(h => rows.push({ name: h.name, target: 0, cur: h.balance, assetId: h.assetId || '' }));
  rows.forEach(r => { r.mix = _rebParts(pf, r.name, r.assetId); r.risk = _rebRiskShare(pf, r.name, r.mix, assets); });

  const reasons = [];
  if (!rows.some(r => r.target > 0)) return { state: 'none', reasons: ['목표 비중이 아직 없어요'] };
  const total = rows.reduce((s, r) => s + r.cur, 0);
  if (total <= 0) return { state: 'none', reasons: ['연결된 계좌에 잔고가 없어요'] };
  rows.forEach(r => { r.curPct = r.cur / total * 100; });

  const check = (label, curPct, target) => {
    const d = curPct - target;
    const hits = [];
    if (st.trigAbs > 0 && Math.abs(d) > st.trigAbs) hits.push(`${d > 0 ? '+' : ''}${d.toFixed(1)}%p`);
    if (st.trigRel > 0 && target > 0 && Math.abs(d) / target * 100 > st.trigRel) hits.push(`목표 대비 ${d > 0 ? '+' : ''}${(d / target * 100).toFixed(0)}%`);
    if (hits.length) reasons.push(`${label}: 현재 ${curPct.toFixed(1)}% / 목표 ${target.toFixed(1)}% (${hits.join(', ')})`);
  };

  const refG = st.refGroup && st.refGroup !== gid ? (pf.groups || []).find(g => g.id === st.refGroup) : null;
  const refT = refG ? _rebGroupAssetTargets(pf, refG.id) : null;
  // 자산군별 (혼합 종목 나눠서)
  const amap = new Map();
  const getA = id => {
    if (!amap.has(id)) { const a = assets.find(x => x.id === id); amap.set(id, { id, name: a ? a.name : '미분류', cur: 0, target: 0, ref: refT ? (refT[id] || 0) : null }); }
    return amap.get(id);
  };
  rows.forEach(r => Object.keys(r.mix).forEach(a => { const e = getA(a); e.cur += r.cur * r.mix[a] / 100; e.target += r.target * r.mix[a] / 100; }));
  if (refT) Object.keys(refT).forEach(a => { if (refT[a] > 0) getA(a); });
  const order = assets.map(a => a.id);
  const assetsLT = [...amap.values()].map(e => Object.assign(e, { curPct: e.cur / total * 100 }))
    .filter(e => e.cur > 0 || e.target > 0 || (e.ref || 0) > 0)
    .sort((a, b) => (order.indexOf(a.id) + 1 || 999) - (order.indexOf(b.id) + 1 || 999));

  if (st.trigLevel === 'asset') assetsLT.forEach(e => { if (e.target > 0 || e.cur > 0) check(e.name, e.curPct, e.target); });
  else rows.forEach(r => { if (r.target > 0) check(r.name || '(이름 없음)', r.curPct, r.target); });
  const orphan = rows.filter(r => r.target <= 0 && r.cur > 0);
  if (orphan.length && st.trigLevel !== 'asset')
    reasons.push(`목표에 없는 보유 종목 ${orphan.length}개 (${orphan.map(r => r.name).slice(0, 3).join(', ')}${orphan.length > 3 ? ' 외' : ''})`);

  if (refG) {
    const diffs = assetsLT.map(e => ({ e, d: e.target - (e.ref || 0) })).filter(x => Math.abs(x.d) >= 0.5);
    if (diffs.length) reasons.push(`기준 그룹 「${refG.name}」과 목표 자산 비율이 달라요: ` + diffs.map(x => `${x.e.name} ${x.d > 0 ? '+' : ''}${x.d.toFixed(1)}%p`).join(', '));
  }
  if (st.riskCap > 0) {
    const riskCur = rows.reduce((s, r) => s + r.curPct * r.risk, 0);
    const riskTgt = rows.reduce((s, r) => s + r.target * r.risk, 0);
    if (riskTgt > st.riskCap + 0.05) reasons.push(`목표의 위험자산 비중 ${riskTgt.toFixed(1)}%가 한도 ${st.riskCap}%를 넘어요`);
    if (st.riskAlert > 0 && riskCur > st.riskAlert + 0.05) reasons.push(`현재 위험자산 비중 ${riskCur.toFixed(1)}%가 알림 기준 ${st.riskAlert}%를 넘어요`);
  }

  const last = ((pf.unitSettings || {})[gid] || {}).lastRebal;
  if (last && last.targets) {
    const snap = {};
    rows.forEach(r => { if (r.target > 0 && r.name) snap[r.name] = (snap[r.name] || 0) + r.target; });
    const ka = Object.keys(last.targets).filter(k => last.targets[k] > 0), kb = Object.keys(snap).filter(k => snap[k] > 0);
    const same = ka.length === kb.length && ka.every(k => Math.abs((last.targets[k] || 0) - (snap[k] || 0)) < 0.001);
    if (!same) reasons.push(`목표 비중이 바뀌었어요 (마지막 리밸런싱 ${last.date} 이후)`);
  }
  if (st.trigMonths > 0 && last && last.date) {
    const months = (Date.now() - new Date(last.date + 'T00:00:00').getTime()) / (30.44 * 864e5);
    if (months >= st.trigMonths) reasons.push(`마지막 리밸런싱(${last.date}) 후 ${Math.floor(months)}개월 지남 (기준 ${st.trigMonths}개월)`);
  }
  return { state: reasons.length ? 'need' : 'ok', reasons };
}
