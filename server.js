const WebSocket = require('ws');
const express = require('express');

const APP_ID = process.env.DERIV_APP_ID;
const TOKEN = process.env.DERIV_API_TOKEN;
const STAKE = parseFloat(process.env.STAKE || '2');
const MULT = parseInt(process.env.MULT || '100', 10);
const FEE_CAP_R = parseFloat(process.env.FEE_CAP_R || '0.6');
const PORT = process.env.PORT || 3000;
const GRAN = 900; // 15m bars

const SYMBOLS = process.env.CRYPTO_SYMBOLS
  ? process.env.CRYPTO_SYMBOLS.split(',')
  : ['BTCUSD', 'ETHUSD'];

// Validated OOS configs (45-day OKX 1m resampled to 15m, 5bps RT, 6-segment check)
const CFG = {
  BTCUSD: { N: 55, sk: 2.5, mb: 72 }, // +0.388R/trade, 1.29 tpd, 4/6 segs, +16.3R total
  ETHUSD: { N: 20, sk: 1.5, mb: 48 }, // +0.224R/trade, 2.70 tpd, 2/6 segs, +21.8R total
};

const app = express();
let ws = null, reqId = 0, isAuthed = false, loginid = null, appId = null, balance = null;
const pending = new Map();
const state = {};
SYMBOLS.forEach(s => (state[s] = { openPos: null, lastSignal: null, lastEntryCheck: null, bars: [] }));

const stats = {
  trades: 0, wins: 0, losses: 0, totalPL: 0, totalCommission: 0,
  skippedFee: 0, lastTrade: null, started: new Date().toISOString(),
};

function send(payload) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    payload.req_id = id;
    pending.set(id, { resolve, reject });
    if (!ws || ws.readyState !== 1) return reject(new Error('ws not connected'));
    ws.send(JSON.stringify(payload));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout')); } }, 30000);
  });
}

function connect() {
  ws = new WebSocket(`wss://ws.derivws.com/websockets/v3?app_id=${APP_ID}&l=EN&brand=deriv`);
  ws.on('open', async () => {
    try {
      const a = await send({ authorize: TOKEN });
      const au = a.authorize;
      loginid = au.loginid;
      balance = au.balance;
      appId = au.app_id;
      isAuthed = !!(loginid && loginid.startsWith('DOT')); // demo accounts only
      console.log(`[auth] loginid=${loginid} balance=${balance} app=${appId} demo=${isAuthed}`);
      if (!isAuthed) console.error('[SAFETY] Not a demo account (loginid must start with DOT). Trading disabled.');
    } catch (e) { console.error('[auth] failed:', e.message); }
  });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.req_id && pending.has(m.req_id)) {
      const p = pending.get(m.req_id);
      pending.delete(m.req_id);
      if (m.error) p.reject(new Error(m.error.message || m.error.code));
      else p.resolve(m);
    }
  });
  ws.on('close', () => { isAuthed = false; setTimeout(connect, 5000); });
  ws.on('error', (e) => console.error('[ws]', e.message));
}

function ewmAtr(bars, n = 14) {
  const a = 1 / n;
  let atr = null;
  for (let i = 0; i < bars.length; i++) {
    const pc = i === 0 ? bars[0].close : bars[i - 1].close;
    const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - pc), Math.abs(bars[i].low - pc));
    atr = atr === null ? tr : atr + a * (tr - atr);
  }
  return atr || 0;
}

async function getCandles(sym) {
  const r = await send({ ticks_history: sym, adjust_start_time: 1, count: 300, end: 'latest', granularity: GRAN, style: 'candles' });
  const bars = r.candles || [];
  const nowBucket = Math.floor(Date.now() / 1000 / GRAN) * GRAN;
  // drop the still-forming candle so signals only use closed bars (backtest-exact)
  if (bars.length && bars[bars.length - 1].epoch >= nowBucket) bars.pop();
  return bars;
}

// Donchian breakout: closed bar crosses the prior N-bar channel; cross condition fires once
function signal(bars, N) {
  const c = bars.map(b => b.close);
  const h = bars.map(b => b.high);
  const l = bars.map(b => b.low);
  const i = c.length - 1;
  if (i < N + 2) return 0;
  const dcHiPrev = Math.max(...h.slice(i - N, i));
  const dcLoPrev = Math.min(...l.slice(i - N, i));
  const dcHiPrev2 = Math.max(...h.slice(i - N - 1, i - 1));
  const dcLoPrev2 = Math.min(...l.slice(i - N - 1, i - 1));
  if (c[i] > dcHiPrev && c[i - 1] <= dcHiPrev2) return 1;
  if (c[i] < dcLoPrev && c[i - 1] >= dcLoPrev2) return -1;
  return 0;
}

async function placeEntry(sym, dir, atr, price) {
  const cfg = CFG[sym];
  const riskFrac = (cfg.sk * atr) / price;
  const slMoney = Math.max(0.1, Math.round(STAKE * MULT * riskFrac * 100) / 100); // 1R in money
  const capMoney = FEE_CAP_R * slMoney;
  const estRT = 2 * STAKE * MULT * 0.00005; // sanity estimate: 5bps per side
  if (estRT > capMoney) {
    stats.skippedFee++;
    console.log(`[fee-gate] ${sym}: sanity estimate $${estRT.toFixed(2)} > cap $${capMoney.toFixed(2)}; skipped`);
    return;
  }
  const params = {
    amount: STAKE, basis: 'stake', contract_type: dir > 0 ? 'multiplier_up' : 'multiplier_down',
    currency: 'USD', multiplier: MULT, symbol: sym, stop_loss: slMoney,
  };
  try {
    try {
      const pr = await send({ proposal: 1, ...params });
      const pc = pr.proposal && pr.proposal.commission;
      if (pc != null && pc * 2 > capMoney) {
        stats.skippedFee++;
        console.log(`[fee-gate] ${sym}: real commission $${Number(pc).toFixed(2)}/side (RT $${(pc * 2).toFixed(2)}) > cap $${capMoney.toFixed(2)}; skipped`);
        return;
      }
      if (pc != null) console.log(`[fee] ${sym} commission $${Number(pc).toFixed(2)}/side vs cap $${capMoney.toFixed(2)}: OK`);
    } catch (e) { console.log('[proposal] (non-fatal)', e.message); }
    const b = await send({ buy: 1, price: STAKE * 1.05, parameters: params });
    const cid = b.buy && (b.buy.contract_id || b.buy.transaction_id);
    stats.totalCommission += b.buy.commission || 0;
    const bars = state[sym].bars;
    state[sym].openPos = {
      id: cid, dir, sl: slMoney, opened: new Date().toISOString(),
      entryBarTime: bars.length ? bars[bars.length - 1].epoch : Math.floor(Date.now() / 1000 / GRAN) * GRAN,
    };
    stats.lastTrade = { sym, dir: dir > 0 ? 'UP' : 'DOWN', contract: cid, at: new Date().toISOString(), sl: slMoney, commission: b.buy.commission };
    console.log(`[entry] ${sym} ${dir > 0 ? 'UP' : 'DOWN'} contract=${cid} SL=$${slMoney} price=${price}`);
  } catch (e) { console.error(`[entry] ${sym} failed:`, e.message); }
}

async function checkSym(sym) {
  const st = state[sym];
  try {
    const bars = await getCandles(sym);
    st.bars = bars;
    if (!bars.length) return;
    const atr = ewmAtr(bars);
    const last = bars[bars.length - 1];
    const price = last.close;
    if (st.openPos) {
      const barsHeld = Math.floor((last.epoch - st.openPos.entryBarTime) / GRAN);
      if (barsHeld >= CFG[sym].mb) {
        try {
          await send({ sell: st.openPos.id });
          console.log(`[exit-timeout] ${sym} sold contract ${st.openPos.id} after ${barsHeld} bars`);
          st.openPos = null;
        } catch (e) {
          console.error(`[sell] ${sym} ${st.openPos.id}:`, e.message);
          if (/not found|does not exist|already|no open/i.test(e.message)) st.openPos = null;
        }
      }
    }
    const sig = signal(bars, CFG[sym].N);
    st.lastSignal = sig;
    st.lastEntryCheck = { at: new Date().toISOString(), price, atr: Math.round(atr * 1e4) / 1e4 };
    if (sig !== 0 && !st.openPos && isAuthed) {
      console.log(`[signal] ${sym} ${sig > 0 ? 'UP' : 'DOWN'} price=${price} atr=${atr.toFixed(2)}`);
      await placeEntry(sym, sig, atr, price);
    }
  } catch (e) { console.error(`[check] ${sym}:`, e.message); }
}

function allChecks() {
  if (!isAuthed) return console.log('[skip] not authorized or not demo');
  SYMBOLS.forEach((s) => checkSym(s));
}

async function refreshPortfolio() {
  try {
    const p = await send({ portfolio: 1 });
    const open = (p.portfolio && p.portfolio.contracts) || [];
    SYMBOLS.forEach((sym) => {
      const st = state[sym];
      if (st.openPos && !open.some((c) => String(c.contract_id) === String(st.openPos.id))) {
        console.log(`[closed] ${sym} contract ${st.openPos.id} no longer open`);
        st.openPos = null;
      }
    });
  } catch (e) { console.error('[portfolio]', e.message); }
}

async function refreshStats() {
  try {
    const pt = await send({ profit_table: 1, limit: 100, sort: 'DESC' });
    const rows = ((pt.profit_table && pt.profit_table.transactions) || []).filter((t) => String(t.app_id) === String(appId));
    stats.trades = rows.length;
    stats.totalPL = rows.reduce((a, t) => a + (Number(t.sell_price) - Number(t.buy_price)), 0);
    stats.wins = rows.filter((t) => Number(t.sell_price) > Number(t.buy_price)).length;
    stats.losses = rows.filter((t) => Number(t.sell_price) <= Number(t.buy_price)).length;
  } catch (e) { console.error('[stats]', e.message); }
}

setInterval(allChecks, 60 * 1000);
setInterval(refreshPortfolio, 60 * 1000);
setInterval(refreshStats, 5 * 60 * 1000);

app.get('/', (req, res) => res.send(`Deriv 15m Donchian crypto bot is running. Symbols: ${SYMBOLS.join(', ')}. Stats at /stats`));
app.get('/stats', (req, res) => res.json({
  loginid, balance, demo: isAuthed, stats,
  positions: SYMBOLS.map((s) => ({ sym: s, open: state[s].openPos, lastCheck: state[s].lastEntryCheck, lastSignal: state[s].lastSignal })),
  configs: CFG,
}));

connect();
setInterval(refreshStats, 60 * 1000); // first sync shortly after start
app.listen(PORT, () => console.log(`listening on ${PORT}`));
