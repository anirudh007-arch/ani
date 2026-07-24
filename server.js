// StockMind AI — local analysis server
// Serves the frontend and provides /api/search + /api/analyze backed by live Yahoo Finance data.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yahooFinance from 'yahoo-finance2';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

try { yahooFinance.suppressNotices(['yahooSurvey', 'ripHistorical']); } catch {}
yahooFinance.setGlobalConfig({ validation: { logErrors: false, logOptionsErrors: false } });

// Yahoo blocks the library's default User-Agent; use a browser one on every request.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const FETCH_OPTS = { validateResult: false, fetchOptions: { headers: { 'User-Agent': UA } } };

// ---------- math helpers ----------
const last = (a) => a[a.length - 1];

function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((s, v) => s + v, 0) / period;
}

function emaSeries(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  const out = [values.slice(0, period).reduce((s, v) => s + v, 0) / period];
  for (let i = period; i < values.length; i++) out.push(values[i] * k + last(out) * (1 - k));
  return out;
}

function rsi(values, period = 14) {
  if (values.length < period + 1) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function macd(values) {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);
  if (!fast.length || !slow.length) return null;
  const line = fast.slice(fast.length - slow.length).map((v, i) => v - slow[i]);
  const signal = emaSeries(line, 9);
  if (!signal.length) return null;
  return { macd: last(line), signal: last(signal), hist: last(line) - last(signal) };
}

function stdev(values) {
  const m = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

// Pivot-based support/resistance from recent daily bars.
function pivotLevels(bars, price) {
  const win = 4;
  const recent = bars.slice(-140);
  const highs = [], lows = [];
  for (let i = win; i < recent.length - win; i++) {
    const seg = recent.slice(i - win, i + win + 1);
    if (recent[i].high >= Math.max(...seg.map(b => b.high))) highs.push(recent[i].high);
    if (recent[i].low <= Math.min(...seg.map(b => b.low))) lows.push(recent[i].low);
  }
  const cluster = (levels) => {
    const out = [];
    for (const lv of levels.sort((a, b) => a - b)) {
      const hit = out.find(c => Math.abs(c.value - lv) / lv < 0.015);
      if (hit) { hit.value = (hit.value * hit.touches + lv) / (hit.touches + 1); hit.touches++; }
      else out.push({ value: lv, touches: 1 });
    }
    return out;
  };
  const res = cluster(highs).filter(c => c.value > price).sort((a, b) => a.value - b.value).slice(0, 3);
  const sup = cluster(lows).filter(c => c.value < price).sort((a, b) => b.value - a.value).slice(0, 3);
  while (res.length < 3) res.push({ value: price * (1.03 + 0.05 * res.length), touches: 1 });
  while (sup.length < 3) sup.push({ value: price * (0.97 - 0.05 * sup.length), touches: 1 });
  const strength = (t) => (t >= 3 ? 'Strong' : t === 2 ? 'Moderate' : 'Minor');
  return { resistances: res, supports: sup, strength };
}

// ---------- formatting helpers ----------
const CURRENCY_SYMBOLS = { USD: '$', INR: '₹', EUR: '€', GBP: '£', GBp: 'p', JPY: '¥', CNY: '¥', HKD: 'HK$', CAD: 'C$', AUD: 'A$', KRW: '₩', BRL: 'R$', CHF: 'CHF ', SGD: 'S$' };

function fmtBig(n, sym) {
  if (n == null || !isFinite(n)) return 'N/A';
  const abs = Math.abs(n);
  if (abs >= 1e12) return sym + (n / 1e12).toFixed(2) + 'T';
  if (abs >= 1e9) return sym + (n / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6) return sym + (n / 1e6).toFixed(2) + 'M';
  return sym + n.toFixed(0);
}
const fmtMoney = (n, sym) => (n == null || !isFinite(n) ? 'N/A' : sym + n.toFixed(2));
const fmtPct = (n, d = 1) => (n == null || !isFinite(n) ? 'N/A' : (n * 100).toFixed(d) + '%');
const fmtNum = (n, d = 2) => (n == null || !isFinite(n) ? 'N/A' : n.toFixed(d));

// ---------- symbol resolution ----------
async function resolveSymbol(query) {
  const results = await yahooFinance.search(query, { quotesCount: 8, newsCount: 0 }, FETCH_OPTS);
  const eq = (results.quotes || []).filter(q => q.symbol && (q.quoteType === 'EQUITY' || q.quoteType === 'ETF'));
  if (!eq.length) throw Object.assign(new Error(`No stock found matching "${query}"`), { status: 404 });
  const exact = eq.find(q => q.symbol.toUpperCase() === query.toUpperCase());
  return (exact || eq[0]).symbol;
}

// ---------- core analysis ----------
async function analyze(query) {
  let symbol;
  try {
    // If the query already looks like a symbol Yahoo knows, use it directly.
    const q = await yahooFinance.quote(query.toUpperCase(), {}, FETCH_OPTS);
    if (q && q.regularMarketPrice != null) symbol = q.symbol || query.toUpperCase();
  } catch {}
  if (!symbol) symbol = await resolveSymbol(query);

  const modules = ['price', 'summaryProfile', 'summaryDetail', 'defaultKeyStatistics', 'financialData', 'recommendationTrend', 'majorHoldersBreakdown', 'earningsTrend'];
  let qs;
  try {
    qs = await yahooFinance.quoteSummary(symbol, { modules }, FETCH_OPTS);
  } catch {
    qs = await yahooFinance.quoteSummary(symbol, { modules: ['price', 'summaryDetail'] }, FETCH_OPTS);
  }

  const price = qs.price || {};
  const profile = qs.summaryProfile || {};
  const detail = qs.summaryDetail || {};
  const stats = qs.defaultKeyStatistics || {};
  const fin = qs.financialData || {};
  const recTrend = (qs.recommendationTrend && qs.recommendationTrend.trend && qs.recommendationTrend.trend[0]) || null;
  const holders = qs.majorHoldersBreakdown || {};

  const period1 = new Date(Date.now() - 400 * 24 * 3600 * 1000);
  const chart = await yahooFinance.chart(symbol, { period1, interval: '1d' }, FETCH_OPTS);
  const bars = (chart.quotes || []).filter(b => b.close != null && b.high != null && b.low != null);
  if (bars.length < 30) throw Object.assign(new Error(`Not enough price history for ${symbol}`), { status: 422 });
  const closes = bars.map(b => b.close);

  const currency = price.currency || chart.meta?.currency || 'USD';
  const sym = CURRENCY_SYMBOLS[currency] || currency + ' ';
  const cur = last(closes);
  const name = price.longName || price.shortName || symbol;
  const sector = profile.sector || (price.quoteType === 'ETF' ? 'ETF / Fund' : 'N/A');
  const industry = profile.industry || sector;
  const exchange = price.exchangeName || chart.meta?.exchangeName || '';

  // Technicals
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);
  const rsi14 = rsi(closes, 14);
  const m = macd(closes);
  const boll = closes.length >= 20 ? (() => {
    const win = closes.slice(-20);
    const mid = win.reduce((s, v) => s + v, 0) / 20;
    const sd = stdev(win);
    return { upper: mid + 2 * sd, mid, lower: mid - 2 * sd };
  })() : null;
  const { resistances, supports, strength } = pivotLevels(bars, cur);
  const dailyRets = closes.slice(1).map((c, i) => c / closes[i] - 1);
  const annVol = stdev(dailyRets) * Math.sqrt(252);
  const yearAgoClose = closes[Math.max(0, closes.length - 252)];
  const yearChange = cur / yearAgoClose - 1;
  const high52 = detail.fiftyTwoWeekHigh ?? Math.max(...closes);
  const low52 = detail.fiftyTwoWeekLow ?? Math.min(...closes);

  // Fundamentals
  const marketCap = price.marketCap ?? detail.marketCap;
  const pe = detail.trailingPE ?? stats.trailingPE ?? null;
  const fwdPe = detail.forwardPE ?? stats.forwardPE ?? null;
  const eps = stats.trailingEps ?? null;
  const pb = stats.priceToBook ?? null;
  const ps = detail.priceToSalesTrailing12Months ?? null;
  const evEbitda = stats.enterpriseToEbitda ?? null;
  const peg = stats.pegRatio ?? (pe && fin.earningsGrowth > 0 ? pe / (fin.earningsGrowth * 100) : null);
  const roe = fin.returnOnEquity ?? null;
  const margin = fin.profitMargins ?? stats.profitMargins ?? null;
  const opMargin = fin.operatingMargins ?? null;
  const revGrowth = fin.revenueGrowth ?? null;
  const earnGrowth = fin.earningsGrowth ?? null;
  const de = fin.debtToEquity != null ? fin.debtToEquity / 100 : null;
  const currentRatio = fin.currentRatio ?? null;
  const fcf = fin.freeCashflow ?? null;
  const fcfYield = fcf && marketCap ? fcf / marketCap : null;
  const divYield = detail.dividendYield ?? null;
  const beta = detail.beta ?? stats.beta ?? null;
  const targetMean = fin.targetMeanPrice ?? null;
  const targetHigh = fin.targetHighPrice ?? null;
  const targetLow = fin.targetLowPrice ?? null;
  const analystCount = fin.numberOfAnalystOpinions ?? null;
  const instPct = holders.institutionsPercentHeld ?? null;

  // ---------- scoring ----------
  let score = 0, factors = 0;
  const add = (v) => { if (v != null) { score += v; factors++; } };
  // Valuation
  if (pe != null) add(pe > 0 && pe < 18 ? 1.5 : pe < 30 ? 0.5 : pe < 45 ? -0.5 : -1.5);
  if (peg != null && peg > 0) add(peg < 1 ? 1.5 : peg < 2 ? 0.5 : -1);
  // Profitability & growth
  if (roe != null) add(roe > 0.2 ? 1.5 : roe > 0.1 ? 0.5 : roe > 0 ? -0.5 : -1.5);
  if (margin != null) add(margin > 0.2 ? 1 : margin > 0.08 ? 0.5 : margin > 0 ? 0 : -1.5);
  if (revGrowth != null) add(revGrowth > 0.15 ? 1.5 : revGrowth > 0.05 ? 0.5 : revGrowth > 0 ? 0 : -1);
  if (earnGrowth != null) add(earnGrowth > 0.15 ? 1 : earnGrowth > 0 ? 0.5 : -1);
  // Balance sheet
  if (de != null) add(de < 0.5 ? 1 : de < 1.5 ? 0 : -1);
  if (currentRatio != null) add(currentRatio > 1.5 ? 0.5 : currentRatio > 1 ? 0 : -0.5);
  // Technicals
  if (sma50 != null) add(cur > sma50 ? 0.75 : -0.75);
  if (sma200 != null) add(cur > sma200 ? 0.75 : -0.75);
  if (rsi14 != null) add(rsi14 > 70 ? -1 : rsi14 < 30 ? 1 : rsi14 > 50 ? 0.25 : -0.25);
  if (m != null) add(m.hist > 0 ? 0.5 : -0.5);
  // Analyst view
  if (targetMean != null) {
    const upside = targetMean / cur - 1;
    add(upside > 0.2 ? 1.5 : upside > 0.05 ? 0.75 : upside > -0.05 ? 0 : -1.5);
  }
  if (recTrend) {
    const bulls = (recTrend.strongBuy || 0) + (recTrend.buy || 0);
    const bears = (recTrend.sell || 0) + (recTrend.strongSell || 0);
    const total = bulls + bears + (recTrend.hold || 0);
    if (total > 0) add(((bulls - bears) / total) * 1.5);
  }

  const norm = factors ? score / factors : 0; // roughly -1.5 .. +1.5
  let rating;
  if (factors < 5) rating = 'NO TRADE';
  else if (norm >= 0.35) rating = 'BUY';
  else if (norm <= -0.35) rating = 'SELL';
  else rating = 'HOLD';
  const confidence = Math.min(94, Math.max(52, Math.round(55 + Math.abs(norm) * 45 + Math.min(factors, 14))));

  const riskLevel = (() => {
    let r = 0;
    if (beta != null) r += beta > 1.6 ? 2 : beta > 1.15 ? 1 : 0;
    if (annVol > 0.5) r += 2; else if (annVol > 0.3) r += 1;
    if (marketCap != null && marketCap < 2e9) r += 2; else if (marketCap != null && marketCap < 10e9) r += 1;
    if (margin != null && margin < 0) r += 1;
    return r >= 4 ? 'Very High' : r >= 3 ? 'High' : r >= 1 ? 'Moderate' : 'Low';
  })();

  const profileType = divYield != null && divYield > 0.03 ? 'Income'
    : (revGrowth != null && revGrowth > 0.2) ? 'Aggressive Growth'
    : (revGrowth != null && revGrowth > 0.08) ? 'Growth'
    : (pe != null && pe > 0 && pe < 16) ? 'Value' : 'Balanced';

  const timeHorizon = riskLevel === 'Very High' ? '6 Months' : profileType.includes('Growth') ? '12 Months' : '12–24 Months';

  const trendWord = sma50 != null && sma200 != null
    ? (cur > sma50 && cur > sma200 ? 'bullish' : cur < sma50 && cur < sma200 ? 'bearish' : 'mixed')
    : 'neutral';

  const statusPe = pe == null ? 'n/a' : pe < 20 ? 'good' : pe < 35 ? 'moderate' : 'elevated';
  const upsidePct = targetMean != null ? targetMean / cur - 1 : null;

  const bullTarget = targetHigh ?? cur * 1.25;
  const bearTarget = targetLow ?? cur * 0.8;

  const recSummary = recTrend
    ? `${(recTrend.strongBuy || 0) + (recTrend.buy || 0)} Buy, ${recTrend.hold || 0} Hold, ${(recTrend.sell || 0) + (recTrend.strongSell || 0)} Sell`
    : 'limited analyst coverage';

  const bollPos = boll ? (cur >= boll.upper ? 'Upper Band' : cur <= boll.lower ? 'Lower Band' : 'Middle Band') : 'N/A';

  return {
    ticker: symbol,
    name, sector, exchange,
    rating, confidence, timeHorizon, riskLevel, profile: profileType,
    price: cur,
    currency, currencySymbol: sym,
    marketCap: fmtBig(marketCap, sym),

    executiveSummary: `${name} (${symbol}) trades at ${fmtMoney(cur, sym)} with a market capitalization of ${fmtBig(marketCap, sym)}. Over the past 12 months the stock has ${yearChange >= 0 ? 'gained' : 'declined'} ${fmtPct(Math.abs(yearChange))}, and it currently sits ${fmtPct(Math.abs(cur / high52 - 1))} below its 52-week high of ${fmtMoney(high52, sym)}. Our composite model across ${factors} live indicators (valuation, profitability, growth, balance-sheet strength, technicals and analyst consensus) produces a ${rating} rating with ${confidence}% confidence. ${upsidePct != null ? `The Wall Street mean price target of ${fmtMoney(targetMean, sym)} implies ${upsidePct >= 0 ? 'an upside' : 'a downside'} of ${fmtPct(Math.abs(upsidePct))}.` : ''}`,

    companyOverview: `${name} operates in the ${industry} industry within the ${sector} sector, listed on ${exchange}. ${profile.longBusinessSummary ? profile.longBusinessSummary.split('. ').slice(0, 3).join('. ') + '.' : `Market capitalization stands at ${fmtBig(marketCap, sym)}.`}`,

    businessModel: profile.longBusinessSummary
      ? profile.longBusinessSummary.split('. ').slice(3, 6).join('. ') + (profile.longBusinessSummary.split('. ').length > 3 ? '.' : '')
      : `${name} generates revenue within the ${industry} space. Trailing profit margin is ${fmtPct(margin)} on ${fmtPct(revGrowth)} year-over-year revenue growth.`,

    industryAnalysis: `${name} competes in ${industry} (${sector}). The company's operating margin of ${fmtPct(opMargin)} and revenue growth of ${fmtPct(revGrowth)} ${revGrowth != null && revGrowth > 0.1 ? 'suggest it is outgrowing typical sector peers' : revGrowth != null && revGrowth > 0 ? 'indicate steady, moderate expansion' : 'point to top-line pressure versus peers'}. ${beta != null ? `A beta of ${fmtNum(beta)} means the stock is ${beta > 1.1 ? 'more volatile than' : beta < 0.9 ? 'less volatile than' : 'roughly in line with'} the broader market.` : ''}`,

    financialAnalysis: `Trailing-twelve-month revenue is ${fmtBig(fin.totalRevenue, sym)} with ${fmtPct(revGrowth)} year-over-year growth. Net profit margin is ${fmtPct(margin)} and operating margin ${fmtPct(opMargin)}. Return on equity stands at ${fmtPct(roe)}. ${fcf != null ? `Free cash flow of ${fmtBig(fcf, sym)} (${fmtPct(fcfYield)} FCF yield) ${fcf > 0 ? 'demonstrates healthy cash generation' : 'is negative, a point of caution'}.` : ''} ${fin.totalCash != null ? `Cash on hand: ${fmtBig(fin.totalCash, sym)}; total debt: ${fmtBig(fin.totalDebt, sym)}.` : ''}`,

    keyRatios: [
      { label: 'P/E Ratio', value: fmtNum(pe, 1), status: statusPe },
      { label: 'EPS (TTM)', value: eps != null ? fmtMoney(eps, sym) : 'N/A', status: eps == null ? 'n/a' : eps > 0 ? 'positive' : 'negative' },
      { label: 'ROE', value: fmtPct(roe), status: roe == null ? 'n/a' : roe > 0.15 ? 'strong' : roe > 0.08 ? 'moderate' : 'weak' },
      { label: 'D/E Ratio', value: fmtNum(de), status: de == null ? 'n/a' : de < 0.5 ? 'low' : de < 1.2 ? 'moderate' : 'high' },
      { label: 'Revenue Growth', value: fmtPct(revGrowth), status: revGrowth == null ? 'n/a' : revGrowth > 0.15 ? 'strong' : revGrowth > 0.03 ? 'moderate' : 'weak' },
      { label: 'Profit Margin', value: fmtPct(margin), status: margin == null ? 'n/a' : margin > 0.2 ? 'excellent' : margin > 0.08 ? 'good' : margin > 0 ? 'fair' : 'negative' },
      { label: 'Current Ratio', value: fmtNum(currentRatio), status: currentRatio == null ? 'n/a' : currentRatio > 1.5 ? 'healthy' : currentRatio > 1 ? 'moderate' : 'tight' },
      { label: 'Dividend Yield', value: fmtPct(divYield), status: divYield == null ? 'n/a' : divYield > 0.03 ? 'strong' : divYield > 0 ? 'positive' : 'n/a' }
    ],

    revenueTrend: `Revenue growth is running at ${fmtPct(revGrowth)} year-over-year${earnGrowth != null ? ` while earnings ${earnGrowth >= 0 ? 'grew' : 'contracted'} ${fmtPct(Math.abs(earnGrowth))}` : ''}. ${earnGrowth != null && revGrowth != null ? (earnGrowth > revGrowth ? 'Earnings outpacing revenue points to margin expansion.' : 'Earnings trailing revenue growth suggests margin compression worth monitoring.') : ''} ${stats.lastFiscalYearEnd ? `Figures reflect the trailing twelve months.` : ''}`,

    valuationMetrics: [
      { label: 'P/E (TTM)', value: fmtNum(pe, 1), benchmark: 'Market avg ≈ 20–25' },
      { label: 'Forward P/E', value: fmtNum(fwdPe, 1), benchmark: pe != null && fwdPe != null ? (fwdPe < pe ? 'Earnings expected to grow' : 'Earnings expected to shrink') : '—' },
      { label: 'PEG Ratio', value: fmtNum(peg), benchmark: '< 1.0 = Undervalued' },
      { label: 'Price/Book', value: fmtNum(pb, 1), benchmark: '< 3 typical for value' },
      { label: 'EV/EBITDA', value: fmtNum(evEbitda, 1), benchmark: '< 12 generally cheap' },
      { label: 'Price/Sales', value: fmtNum(ps, 1), benchmark: 'Lower = cheaper' }
    ],

    fairValue: targetMean != null
      ? `The consensus of ${analystCount ?? 'covering'} analysts puts fair value at ${fmtMoney(targetMean, sym)} (range ${fmtMoney(targetLow, sym)} – ${fmtMoney(targetHigh, sym)}). Versus the current price of ${fmtMoney(cur, sym)}, the stock appears ${upsidePct > 0.1 ? 'undervalued' : upsidePct > -0.05 ? 'fairly valued' : 'overvalued'} with ${fmtPct(Math.abs(upsidePct))} ${upsidePct >= 0 ? 'upside' : 'downside'} to target.`
      : `Insufficient analyst coverage for a consensus target. On multiples, the stock trades at ${fmtNum(pe, 1)}x trailing earnings and ${fmtNum(pb, 1)}x book value.`,

    marketSentiment: `Analyst consensus: ${recSummary}${fin.recommendationKey ? ` (overall: ${String(fin.recommendationKey).replace('_', ' ')})` : ''}. ${instPct != null ? `Institutions hold ${fmtPct(instPct)} of shares outstanding.` : ''} The technical trend is ${trendWord}, with 14-day RSI at ${fmtNum(rsi14, 0)} (${rsi14 > 70 ? 'overbought' : rsi14 < 30 ? 'oversold' : 'neutral'}).`,

    technicalAnalysis: `${symbol} trades at ${fmtMoney(cur, sym)} — ${sma50 != null ? `${cur > sma50 ? 'above' : 'below'} its 50-day moving average (${fmtMoney(sma50, sym)})` : ''}${sma200 != null ? ` and ${cur > sma200 ? 'above' : 'below'} its 200-day moving average (${fmtMoney(sma200, sym)})` : ''}, indicating a ${trendWord} intermediate trend. Annualized volatility is ${fmtPct(annVol, 0)}. The 52-week range is ${fmtMoney(low52, sym)} – ${fmtMoney(high52, sym)}.`,

    supportResistance: [
      ...resistances.slice().reverse().map((r, i) => ({ type: 'Resistance ' + (resistances.length - i), value: fmtMoney(r.value, sym), strength: strength(r.touches) })),
      { type: 'Current Price', value: fmtMoney(cur, sym), strength: '-' },
      ...supports.map((s, i) => ({ type: 'Support ' + (i + 1), value: fmtMoney(s.value, sym), strength: strength(s.touches) }))
    ],

    techIndicators: [
      { name: 'RSI (14)', value: fmtNum(rsi14, 1), signal: rsi14 == null ? 'N/A' : rsi14 > 70 ? 'Overbought' : rsi14 < 30 ? 'Oversold' : 'Neutral' },
      { name: 'MACD', value: m ? fmtNum(m.macd) + ' / signal ' + fmtNum(m.signal) : 'N/A', signal: m ? (m.hist > 0 ? 'Bullish' : 'Bearish') : 'N/A' },
      { name: '50-day MA', value: fmtMoney(sma50, sym), signal: sma50 == null ? 'N/A' : cur > sma50 ? 'Above' : 'Below' },
      { name: '200-day MA', value: fmtMoney(sma200, sym), signal: sma200 == null ? 'N/A' : cur > sma200 ? 'Above' : 'Below' },
      { name: 'Bollinger Bands (20,2)', value: bollPos, signal: bollPos === 'Upper Band' ? 'Potential Reversal' : bollPos === 'Lower Band' ? 'Potential Bounce' : 'Neutral' }
    ],

    riskAnalysis: `Overall risk is classified as ${riskLevel}. ${beta != null ? `Beta of ${fmtNum(beta)} and ` : ''}annualized volatility of ${fmtPct(annVol, 0)} frame the price risk. ${de != null && de > 1.2 ? `Debt-to-equity of ${fmtNum(de)} adds balance-sheet risk. ` : ''}${margin != null && margin < 0 ? 'The company is currently unprofitable, which raises execution risk. ' : ''}${marketCap != null && marketCap < 2e9 ? 'Small market capitalization can mean lower liquidity and larger price swings. ' : ''}`,

    macroFactors: `As a ${sector} name${beta != null ? ` with a beta of ${fmtNum(beta)}` : ''}, ${symbol} is ${beta != null && beta > 1.1 ? 'more sensitive than average' : 'moderately sensitive'} to broad market moves, interest-rate shifts and macro sentiment. ${divYield != null && divYield > 0.03 ? 'Its dividend yield offers some cushion in risk-off environments.' : 'Growth-oriented cash flows make the valuation sensitive to discount-rate changes.'}`,

    keyRisks: [
      { risk: 'Market / Volatility Risk', level: annVol > 0.45 ? 'High' : annVol > 0.28 ? 'Medium' : 'Low', desc: `Annualized volatility of ${fmtPct(annVol, 0)}${beta != null ? ` and beta of ${fmtNum(beta)}` : ''} determine how sharply the stock moves with the market.` },
      { risk: 'Valuation Risk', level: pe == null ? 'Medium' : pe > 40 || (peg != null && peg > 2.5) ? 'High' : pe > 25 ? 'Medium' : 'Low', desc: pe != null ? `At ${fmtNum(pe, 1)}x trailing earnings${peg != null ? ` (PEG ${fmtNum(peg)})` : ''}, ${pe > 30 ? 'expectations are demanding — any growth miss could compress the multiple.' : 'the multiple leaves reasonable room for error.'}` : 'No trailing earnings to anchor valuation — the stock is priced on future expectations.' },
      { risk: 'Balance Sheet Risk', level: de == null ? 'Medium' : de > 1.5 ? 'High' : de > 0.7 ? 'Medium' : 'Low', desc: de != null ? `Debt-to-equity of ${fmtNum(de)} with a current ratio of ${fmtNum(currentRatio)}.` : 'Leverage data unavailable for this listing.' },
      { risk: 'Profitability Risk', level: margin == null ? 'Medium' : margin < 0 ? 'High' : margin < 0.08 ? 'Medium' : 'Low', desc: margin != null ? `Net margin of ${fmtPct(margin)} ${margin < 0 ? '— the company is loss-making.' : margin < 0.08 ? 'is thin; cost pressure could erase profits.' : 'provides a solid buffer.'}` : 'Margin data unavailable.' },
      { risk: 'Momentum Risk', level: trendWord === 'bearish' ? 'High' : trendWord === 'mixed' ? 'Medium' : 'Low', desc: `Price is trading ${trendWord === 'bullish' ? 'above' : trendWord === 'bearish' ? 'below' : 'around'} its key moving averages; ${trendWord === 'bearish' ? 'downtrends can persist longer than expected.' : trendWord === 'bullish' ? 'trend remains supportive but reversals from highs can be sharp.' : 'a decisive break in either direction would set the next trend.'}` }
    ],

    bullCase: `If ${name} sustains ${revGrowth != null ? fmtPct(revGrowth) + ' revenue growth' : 'its current trajectory'}${margin != null && margin > 0 ? ` at ${fmtPct(margin)} margins` : ''}${upsidePct != null && upsidePct > 0 ? `, and the stock re-rates toward the analyst high target,` : ','} the stock could reach ${fmtMoney(bullTarget, sym)} (${fmtPct(bullTarget / cur - 1)} from here) within the ${timeHorizon.toLowerCase()} horizon. ${rsi14 != null && rsi14 < 40 ? 'A depressed RSI leaves room for a momentum recovery.' : ''}`,

    bearCase: `If growth disappoints or the market de-rates ${sector} names, downside toward ${fmtMoney(bearTarget, sym)} (${fmtPct(bearTarget / cur - 1)}) is plausible — near the analyst low target${supports[0] ? ` and the ${fmtMoney(supports[0].value, sym)} technical support zone` : ''}. ${pe != null && pe > 30 ? 'The elevated multiple amplifies any earnings miss.' : ''}`,

    growthOpportunities: `${earnGrowth != null && earnGrowth > 0 ? `Earnings grew ${fmtPct(earnGrowth)} year-over-year, and forward P/E of ${fmtNum(fwdPe, 1)} versus trailing ${fmtNum(pe, 1)} implies the street expects ${fwdPe != null && pe != null && fwdPe < pe ? 'continued earnings expansion' : 'flat-to-lower earnings'}.` : `Forward estimates imply ${fwdPe != null && pe != null && fwdPe < pe ? 'earnings recovery ahead' : 'muted near-term earnings momentum'}.`} ${fcf != null && fcf > 0 ? `Positive free cash flow of ${fmtBig(fcf, sym)} funds reinvestment, buybacks or dividends.` : ''}`,

    competitivePosition: `${name} ${marketCap != null && marketCap > 1e11 ? 'is a large-cap leader' : marketCap != null && marketCap > 1e10 ? 'is an established mid/large-cap player' : 'is a smaller player'} in ${industry}. ${roe != null && roe > 0.15 ? `A ${fmtPct(roe)} return on equity signals durable competitive advantages.` : roe != null ? `Return on equity of ${fmtPct(roe)} is modest relative to quality franchises.` : ''} ${margin != null && margin > 0.15 ? 'Above-average margins point to real pricing power.' : ''}`,

    institutionalOwnership: instPct != null
      ? `Institutional investors hold ${fmtPct(instPct)} of shares${holders.insidersPercentHeld != null ? `, with insiders at ${fmtPct(holders.insidersPercentHeld)}` : ''}. ${instPct > 0.7 ? 'Heavy institutional ownership indicates strong professional conviction.' : instPct > 0.4 ? 'Meaningful institutional interest supports liquidity and coverage.' : 'Relatively low institutional ownership — retail flows may drive short-term moves.'}`
      : 'Institutional ownership data is not available for this listing.',

    investmentThesis: `Our composite of ${factors} live data points yields a ${rating} rating at ${confidence}% confidence. ${rating === 'BUY' ? `Fundamentals (${fmtPct(roe)} ROE, ${fmtPct(revGrowth)} revenue growth), a ${trendWord} technical trend and ${upsidePct != null ? fmtPct(Math.abs(upsidePct)) + (upsidePct >= 0 ? ' analyst upside' : ' downside') : 'analyst positioning'} collectively support accumulating the stock.` : rating === 'SELL' ? `Weak scoring across valuation, momentum and analyst positioning argues for reducing exposure.` : rating === 'HOLD' ? `Strengths and weaknesses roughly offset at the current price — existing holders can stay invested while new buyers may wait for a better entry.` : `Data coverage for this listing is too thin for a reliable call — treat any position as speculative.`} Best suited to ${profileType.toLowerCase()} investors over a ${timeHorizon.toLowerCase()} horizon. This is automated analysis of public data, not personalized financial advice.`,

    history: bars.map((b, i) => ({
      d: (b.date instanceof Date ? b.date : new Date(b.date)).toISOString().slice(0, 10),
      c: +b.close.toFixed(2),
      v: b.volume ?? 0,
      s50: i >= 49 ? +(closes.slice(i - 49, i + 1).reduce((s, x) => s + x, 0) / 50).toFixed(2) : null,
      s200: i >= 199 ? +(closes.slice(i - 199, i + 1).reduce((s, x) => s + x, 0) / 200).toFixed(2) : null
    })),

    generatedAt: new Date().toISOString()
  };
}

// ---------- HTTP server ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' };

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q) return sendJSON(res, 400, { error: 'Missing query' });
      const results = await yahooFinance.search(q, { quotesCount: 8, newsCount: 0 }, FETCH_OPTS);
      const quotes = (results.quotes || [])
        .filter(r => r.symbol && (r.quoteType === 'EQUITY' || r.quoteType === 'ETF'))
        .map(r => ({ ticker: r.symbol, name: r.shortname || r.longname || r.symbol, exchange: r.exchDisp || r.exchange || '', type: r.quoteType }));
      return sendJSON(res, 200, { quotes });
    }

    if (u.pathname === '/api/analyze') {
      const q = (u.searchParams.get('ticker') || '').trim();
      if (!q) return sendJSON(res, 400, { error: 'Missing ticker' });
      console.log(`[${new Date().toLocaleTimeString()}] analyzing: ${q}`);
      const report = await analyze(q);
      return sendJSON(res, 200, report);
    }

    // static
    let file = u.pathname === '/' ? '/stockmind.html' : u.pathname;
    const full = path.join(__dirname, path.normalize(file).replace(/^([.][.][/\\])+/, ''));
    if (!full.startsWith(__dirname) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (err) {
    const status = err.status || 500;
    const msg = status === 404 ? err.message : `Could not analyze "${u.searchParams.get('ticker') || ''}": ${err.message || 'unknown error'}`;
    console.error('ERROR:', err.message);
    sendJSON(res, status, { error: msg });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — is another copy of the server running?`);
    console.error(`Close it, or run on a different port:  set PORT=3001 && npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, () => {
  console.log(`StockMind AI running at http://localhost:${PORT}`);
});
