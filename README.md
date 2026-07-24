# StockMind AI

A self-contained stock research tool: type any stock (ticker or company name, any major exchange worldwide) and get a full research report built from **live market data** — fundamentals, valuation, technicals, support/resistance, risks, bull/bear cases, and a composite Buy/Hold/Sell rating.

## Quick start

```
npm install
npm start
```

Then open **http://localhost:3000**, type a stock (e.g. `AAPL`, `TSLA`, `INFY`, `RELIANCE.NS`, or just "tata motors"), and click **Generate Research Report**.

## How it works

- **server.js** — a Node HTTP server (no framework) that serves the frontend and exposes:
  - `GET /api/search?q=` — live ticker/company search (any exchange, via Yahoo Finance)
  - `GET /api/analyze?ticker=` — fetches quote, fundamentals, analyst estimates, institutional ownership, and ~400 days of daily prices, then computes:
    - Technicals: SMA-50/200, RSI-14, MACD (12/26/9), Bollinger Bands (20,2), annualized volatility, pivot-based support/resistance levels
    - Fundamentals: P/E, PEG, ROE, margins, debt/equity, current ratio, FCF yield, growth rates
    - A weighted composite score across ~14 indicators → **BUY / HOLD / SELL / NO TRADE** rating with a confidence %, risk level, and investor-profile fit
- **stockmind.html** — the frontend. Live debounced autocomplete, animated analysis flow, tabbed report modal with an **interactive price chart** (Chart.js: hover tooltips, 1M/3M/6M/1Y ranges, 50/200-day MA overlays, volume bars), and a **Download** button that exports the report — chart image included — as a standalone HTML file (print to PDF from there).

Data comes from Yahoo Finance's public API via the `yahoo-finance2` library (pinned to 2.13.3 — 2.14.x is a partial rewrite missing most modules). Prices are shown in the listing's native currency (₹ for NSE, $ for US, etc.).

> Note: this generates automated analysis of public data — it is not personalized financial advice.
