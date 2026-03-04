const path = require("path");
const crypto = require("crypto");
const express = require("express");
const {
  insertTick,
  listTicks,
  createUser,
  getUserByUsername,
  getUserByEmail,
  getUserById,
  updateUserProfile,
  updateUserPassword,
  deleteUserById,
  createSession,
  getSession,
  deleteSession,
  ensureAccount,
  getAccountByUser,
  updateBalance,
  addBalance,
  insertPosition,
  listOpenPositionsByUser,
  getOpenPositionByIdForUser,
  closePositionForUser,
  listClosedPositionsByUser,
  listClosedPositionsPageByUser,
  countClosedPositionsByUser,
  getOpenInitialMarginSumByUser,
  sumOpenReservedMarginByUser,
  listLeaderboard,
  listUsersWithBalances,
  insertLimitOrder,
  listOpenLimitOrdersByUser,
  listOpenLimitOrdersByUserAndSymbol,
  listOpenLimitOrdersBySymbol,
  getOpenLimitOrderByIdForUser,
  markLimitOrderExecuted,
  markLimitOrderCancelled,
} = require("./db");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;
const COINGLASS_URL = "https://fapi.coinglass.com/api/coin/v2/info?symbol=";
const TRACKED_SYMBOLS = ["INIT", "PEPE", "BTC", "ETH", "SOL", "DOGE", "XRP", "BNB", "ADA", "AVAX"];
const DEFAULT_SYMBOL = "INIT";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;
const COINGLASS_CACHE_TTL_MS = 500;
const LOCAL_ONLY_API = (process.env.LOCAL_ONLY_API || "true").toLowerCase() !== "false";
const HAS_API_IP_WHITELIST = typeof process.env.API_IP_WHITELIST === "string" && process.env.API_IP_WHITELIST.trim() !== "";
const MAKER_FEE_RATE = 0.0002;
const TAKER_FEE_RATE = 0.0005;
const CHART_INTERVALS_MS = {
  "1m": 60 * 1000,
  "5m": 5 * 60 * 1000,
  "10m": 10 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "12h": 12 * 60 * 60 * 1000,
};
const coinglassMarketCache = new Map();

app.use(express.json());
app.use(express.static(path.join(process.cwd(), "public")));

function normalizeIp(ip) {
  const raw = String(ip || "").trim();
  if (!raw) return "";
  if (raw === "::1") return "127.0.0.1";
  if (raw.startsWith("::ffff:")) return raw.slice("::ffff:".length);
  return raw;
}

function getClientIp(req) {
  const candidate = req.socket?.remoteAddress || req.ip || "";
  return normalizeIp(candidate);
}

function parseApiIpWhitelist(raw) {
  const value = String(raw || "").trim();
  if (!value) return new Set(["127.0.0.1"]);
  const lower = value.toLowerCase();
  if (value === "*" || lower === "all") return null;
  const parsed = value
    .split(",")
    .map((ip) => normalizeIp(ip))
    .filter(Boolean);
  if (parsed.length === 0) return new Set(["127.0.0.1"]);
  if (parsed.includes("*") || parsed.some((ip) => ip.toLowerCase() === "all")) return null;
  return new Set(parsed);
}

const API_IP_WHITELIST = HAS_API_IP_WHITELIST
  ? parseApiIpWhitelist(process.env.API_IP_WHITELIST)
  : (LOCAL_ONLY_API ? new Set(["127.0.0.1"]) : null);

app.use("/api", (req, res, next) => {
  if (!API_IP_WHITELIST) return next();
  const ip = getClientIp(req);
  if (!API_IP_WHITELIST.has(ip)) {
    return res.status(401).json({ ok: false, error: "not authorized from this ip" });
  }
  return next();
});

function sanitizeSymbol(input) {
  const symbol = (input || DEFAULT_SYMBOL).toString().toUpperCase();
  return TRACKED_SYMBOLS.includes(symbol) ? symbol : DEFAULT_SYMBOL;
}

function sanitizeInterval(input) {
  const key = (input || "5m").toString();
  return CHART_INTERVALS_MS[key] ? key : "5m";
}

function sanitizeMarginMode(input) {
  return String(input || "isolated").toLowerCase() === "cross" ? "cross" : "isolated";
}

function sanitizeInputMode(input) {
  return String(input || "value").toLowerCase() === "coin" ? "coin" : "value";
}

function calcFee(notional, rate) {
  return Math.abs(notional) * rate;
}

function sanitizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function sanitizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

function readNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function deepFindNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const v = readNumber(obj[key]);
    if (v !== null) return v;
  }
  for (const value of Object.values(obj)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = deepFindNumber(item, keys);
        if (found !== null) return found;
      }
    } else if (value && typeof value === "object") {
      const found = deepFindNumber(value, keys);
      if (found !== null) return found;
    }
  }
  return null;
}

function normalizeMarketPayload(raw, symbol) {
  const base = raw?.data ?? raw ?? {};
  const price = deepFindNumber(base, ["price", "markPrice", "lastPrice", "indexPrice"]) ?? 0.00001;
  const fundingRate = deepFindNumber(base, ["fundingRate", "funding"]) ?? 0;
  const openInterest = deepFindNumber(base, ["openInterest", "oi", "open_interest"]) ?? 0;
  const volume24h = deepFindNumber(base, ["volume24h", "volUsd24h", "volume", "turnover24h"]) ?? 0;
  const change24h = deepFindNumber(base, ["change24h", "priceChangePercent"]) ?? 0;
  return { symbol, price, fundingRate, openInterest, volume24h, change24h, raw: raw ?? null };
}

async function fetchCoinglassMarketDirect(symbol) {
  const headers = { Accept: "application/json" };
  if (process.env.COINGLASS_API_KEY) headers.coinglassSecret = process.env.COINGLASS_API_KEY;
  const response = await fetch(`${COINGLASS_URL}${encodeURIComponent(symbol)}`, { headers });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Coinglass error ${response.status}: ${body}`);
  }
  return response.json();
}

async function fetchCoinglassMarket(symbol) {
  const now = Date.now();
  const cached = coinglassMarketCache.get(symbol);
  if (cached?.data && cached.expiresAt > now) return cached.data;
  if (cached?.inflight) return cached.inflight;

  const inflight = (async () => {
    try {
      const raw = await fetchCoinglassMarketDirect(symbol);
      coinglassMarketCache.set(symbol, {
        data: raw,
        expiresAt: Date.now() + COINGLASS_CACHE_TTL_MS,
        inflight: null,
      });
      return raw;
    } catch (err) {
      const stale = coinglassMarketCache.get(symbol);
      if (stale?.data) {
        coinglassMarketCache.set(symbol, {
          data: stale.data,
          expiresAt: Date.now() + 100,
          inflight: null,
        });
        return stale.data;
      }
      throw err;
    } finally {
      const current = coinglassMarketCache.get(symbol);
      if (current?.inflight) {
        coinglassMarketCache.set(symbol, {
          data: current.data ?? null,
          expiresAt: current.expiresAt ?? 0,
          inflight: null,
        });
      }
    }
  })();

  coinglassMarketCache.set(symbol, {
    data: cached?.data ?? null,
    expiresAt: cached?.expiresAt ?? 0,
    inflight,
  });
  return inflight;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, original] = String(stored || "").split(":");
  if (!salt || !original) return false;
  const computed = crypto.scryptSync(password, salt, 64).toString("hex");
  const a = Buffer.from(original, "hex");
  const b = Buffer.from(computed, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createToken() {
  return crypto.randomBytes(32).toString("hex");
}

function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, username: u.username, role: u.role, created_at: u.created_at };
}

function calcPosition({ side, amountUsdt, leverage, entryPrice, maintenanceMarginRate = 0.005 }) {
  const margin = amountUsdt;
  const notional = margin * leverage;
  const qty = notional / entryPrice;
  const liquidationPrice =
    side === "long"
      ? entryPrice * (1 - 1 / leverage + maintenanceMarginRate)
      : entryPrice * (1 + 1 / leverage - maintenanceMarginRate);
  return {
    side,
    margin,
    notional,
    qty,
    leverage,
    entryPrice,
    initialMargin: margin,
    maintenanceMargin: notional * maintenanceMarginRate,
    maintenanceMarginRate,
    liquidationPrice,
  };
}

function calcPnl(side, qty, entryPrice, markPrice) {
  return side === "long" ? (markPrice - entryPrice) * qty : (entryPrice - markPrice) * qty;
}

function estimateCrossLiquidationPrice(position, totalCrossUnrealizedPnl, walletBalance, usedMargin, markPriceMap) {
  if (!position || position.margin_mode !== "cross") return position?.liquidation_price;
  if (!Number.isFinite(position.qty) || position.qty <= 0) return null;

  const currentMark = markPriceMap[position.symbol] ?? position.entry_price;
  const thisPositionUnrealized = calcPnl(position.side, position.qty, position.entry_price, currentMark);
  const otherCrossUnrealizedPnl = totalCrossUnrealizedPnl - thisPositionUnrealized;
  const requiredPnlForBalanceZero = usedMargin - walletBalance - otherCrossUnrealizedPnl;
  const estPrice =
    position.side === "long"
      ? position.entry_price + (requiredPnlForBalanceZero / position.qty)
      : position.entry_price - (requiredPnlForBalanceZero / position.qty);
  if (!Number.isFinite(estPrice) || estPrice <= 0) return null;
  return estPrice;
}

function enrichOpenPositions(positions, markPriceMap, marginState = null) {
  let totalCrossUnrealizedPnl = 0;
  if (marginState && Number.isFinite(marginState.crossUnrealizedPnl)) {
    totalCrossUnrealizedPnl = marginState.crossUnrealizedPnl;
  } else {
    for (const p of positions) {
      if (p.margin_mode !== "cross") continue;
      const markPrice = markPriceMap[p.symbol] ?? p.entry_price;
      totalCrossUnrealizedPnl += calcPnl(p.side, p.qty, p.entry_price, markPrice);
    }
  }

  const walletBalance = Number.isFinite(marginState?.walletBalance) ? marginState.walletBalance : 0;
  const usedMargin = Number.isFinite(marginState?.usedMargin)
    ? marginState.usedMargin
    : positions.reduce((sum, p) => sum + (p.initial_margin || 0), 0);

  return positions.map((p) => {
    const markPrice = markPriceMap[p.symbol] ?? p.entry_price;
    const unrealizedPnl = calcPnl(p.side, p.qty, p.entry_price, markPrice);
    const roiPct = p.initial_margin ? (unrealizedPnl / p.initial_margin) * 100 : 0;
    const liquidationPrice = estimateCrossLiquidationPrice(p, totalCrossUnrealizedPnl, walletBalance, usedMargin, markPriceMap);
    return { ...p, mark_price: markPrice, unrealized_pnl: unrealizedPnl, roi_pct: roiPct, liquidation_price: liquidationPrice };
  });
}

async function calcMarginState(userId, openPositions = null, markPriceMap = null) {
  ensureAccount(userId, 1000);
  const account = getAccountByUser(userId);
  const usedMargin = getOpenInitialMarginSumByUser(userId);
  const reservedMargin = sumOpenReservedMarginByUser(userId);
  const open = openPositions || listOpenPositionsByUser(userId);

  let resolvedPriceMap = markPriceMap || {};
  if (!markPriceMap) {
    const uniqueSymbols = [...new Set(open.map((p) => p.symbol))];
    const priceEntries = await Promise.all(uniqueSymbols.map(async (symbol) => [symbol, await resolveCurrentPrice(symbol)]));
    resolvedPriceMap = Object.fromEntries(priceEntries);
  }

  let crossUnrealizedPnl = 0;
  for (const p of open) {
    if (p.margin_mode !== "cross") continue;
    const markPrice = resolvedPriceMap[p.symbol] ?? p.entry_price;
    crossUnrealizedPnl += calcPnl(p.side, p.qty, p.entry_price, markPrice);
  }

  const walletAfterCrossPnl = account.balance + crossUnrealizedPnl;
  const balance = Math.max(0, walletAfterCrossPnl - usedMargin);
  return {
    walletBalance: account.balance,
    walletAfterCrossPnl,
    balance,
    crossUnrealizedPnl,
    usedMargin,
    reservedMargin,
    availableMargin: Math.max(0, balance - reservedMargin),
  };
}

function liquidateCrossPositions(userId, positions, markPriceMap) {
  const crossPositions = positions.filter((p) => p.margin_mode === "cross");
  if (crossPositions.length === 0) return { liquidated: false, closedCount: 0 };

  const account = getAccountByUser(userId);
  let remainingWallet = Math.max(0, account.balance);
  const closedAt = Date.now();

  for (const position of crossPositions) {
    const closePrice = markPriceMap[position.symbol] ?? position.entry_price;
    const grossPnl = calcPnl(position.side, position.qty, position.entry_price, closePrice);
    const closeFee = Math.abs(position.qty * closePrice) * (position.fee_rate || 0.0005);
    const totalFee = (position.open_fee || 0) + closeFee;
    const computedRealizedPnl = grossPnl - totalFee;
    const realizedPnl = Math.max(-remainingWallet, computedRealizedPnl);
    remainingWallet = Math.max(0, remainingWallet + realizedPnl);
    closePositionForUser(position.id, userId, closePrice, closeFee, realizedPnl, closedAt);
  }

  updateBalance(userId, remainingWallet);
  return { liquidated: true, closedCount: crossPositions.length };
}

function liquidateIsolatedPositions(userId, positions, markPriceMap) {
  const isolatedPositions = positions.filter((p) => p.margin_mode === "isolated");
  if (isolatedPositions.length === 0) return { liquidated: false, closedCount: 0 };

  const closedAt = Date.now();
  let totalRealizedPnl = 0;
  let closedCount = 0;

  for (const position of isolatedPositions) {
    const closePrice = markPriceMap[position.symbol] ?? position.entry_price;
    const grossPnl = calcPnl(position.side, position.qty, position.entry_price, closePrice);
    const roiPct = position.initial_margin ? (grossPnl / position.initial_margin) * 100 : 0;
    if (roiPct > -100) continue;

    const closeFee = Math.abs(position.qty * closePrice) * (position.fee_rate || 0.0005);
    const totalFee = (position.open_fee || 0) + closeFee;
    const computedRealizedPnl = grossPnl - totalFee;
    const maxIsolatedLoss = -(position.initial_margin || 0);
    const realizedPnl = Math.max(maxIsolatedLoss, computedRealizedPnl);
    closePositionForUser(position.id, userId, closePrice, closeFee, realizedPnl, closedAt);
    totalRealizedPnl += realizedPnl;
    closedCount += 1;
  }

  if (closedCount > 0) addBalance(userId, totalRealizedPnl);
  return { liquidated: closedCount > 0, closedCount };
}

async function openPositionFromOrder(order, executionPrice, executionType) {
  const side = order.side === "buy" ? "long" : "short";
  const margin = order.reserved_margin;
  const leverage = order.leverage;
  const preview = calcPosition({
    side,
    amountUsdt: margin,
    leverage,
    entryPrice: executionPrice,
  });
  const feeRate = executionType === "maker" ? MAKER_FEE_RATE : TAKER_FEE_RATE;
  const openFee = calcFee(preview.notional, feeRate);

  const id = insertPosition({
    user_id: order.user_id,
    symbol: order.symbol,
    side,
    margin_mode: order.margin_mode,
    order_type: executionType,
    fee_rate: feeRate,
    open_fee: openFee,
    amount_usdt: margin,
    leverage,
    qty: preview.qty,
    entry_price: preview.entryPrice,
    liquidation_price: preview.liquidationPrice,
    initial_margin: preview.initialMargin,
    opened_at: Date.now(),
  });
  return { id, preview, executionType, feeRate, openFee };
}

async function processOpenLimitOrdersForSymbol(symbol, currentPrice) {
  const orders = listOpenLimitOrdersBySymbol(symbol);
  for (const order of orders) {
    const shouldExecute =
      (order.side === "buy" && currentPrice <= order.limit_price) ||
      (order.side === "sell" && currentPrice >= order.limit_price);
    if (!shouldExecute) continue;
    await openPositionFromOrder(order, order.limit_price, "maker");
    markLimitOrderExecuted(order.id, "maker", MAKER_FEE_RATE, Date.now());
  }
}

function buildSyntheticOrderbook(midPrice) {
  const bids = [];
  const asks = [];
  for (let i = 1; i <= 10; i += 1) {
    const spread = midPrice * 0.0005 * i;
    const bidPrice = Math.max(0.00000001, midPrice - spread);
    const askPrice = midPrice + spread;
    const qty = 1000 + i * 250;
    bids.push({ price: bidPrice, qty });
    asks.push({ price: askPrice, qty });
  }
  return { bids, asks };
}

function aggregateUserOrdersToBook(userOrders) {
  const bidMap = new Map();
  const askMap = new Map();
  for (const o of userOrders) {
    const key = Number(o.limit_price).toFixed(8);
    if (o.side === "buy") {
      bidMap.set(key, (bidMap.get(key) || 0) + o.qty);
    } else {
      askMap.set(key, (askMap.get(key) || 0) + o.qty);
    }
  }
  const bids = [...bidMap.entries()].map(([price, qty]) => ({ price: Number(price), qty }));
  const asks = [...askMap.entries()].map(([price, qty]) => ({ price: Number(price), qty }));
  return { bids, asks };
}

async function resolveCurrentPrice(symbol) {
  try {
    const raw = await fetchCoinglassMarket(symbol);
    const market = normalizeMarketPayload(raw, symbol);
    insertTick(symbol, market.price, Date.now());
    return market.price;
  } catch (_err) {
    const ticks = listTicks(symbol, 1);
    return ticks[0]?.price ?? 0.00001;
  }
}

function getBearerToken(req) {
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) return null;
  return auth.slice("Bearer ".length).trim();
}

function requireAuth(req, res, next) {
  const requestIp = getClientIp(req);
  const token = getBearerToken(req);
  if (!token) return res.status(401).json({ ok: false, error: "missing auth token" });
  const session = getSession(token);
  if (!session) return res.status(401).json({ ok: false, error: "invalid session" });
  if (session.client_ip && normalizeIp(session.client_ip) !== requestIp) {
    return res.status(401).json({ ok: false, error: "session ip mismatch" });
  }
  if (session.expires_at < Date.now()) {
    deleteSession(token);
    return res.status(401).json({ ok: false, error: "session expired" });
  }
  const user = getUserById(session.user_id);
  if (!user) return res.status(401).json({ ok: false, error: "user not found" });
  req.auth = { token, user };
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.auth?.user || req.auth.user.role !== "admin") {
    return res.status(403).json({ ok: false, error: "admin only" });
  }
  return next();
}

app.post("/api/auth/register", (req, res) => {
  const email = sanitizeEmail(req.body.email);
  const name = String(req.body.name || "").trim();
  const username = sanitizeUsername(req.body.username);
  const password = String(req.body.password || "");

  if (!email || !name || !username || !password) {
    return res.status(400).json({ ok: false, error: "email, name, username, password are required" });
  }
  if (password.length < 6) {
    return res.status(400).json({ ok: false, error: "password must be at least 6 chars" });
  }
  if (getUserByEmail(email)) return res.status(409).json({ ok: false, error: "email already used" });
  if (getUserByUsername(username)) return res.status(409).json({ ok: false, error: "username already used" });

  const userId = createUser({
    email,
    name,
    username,
    passwordHash: hashPassword(password),
    createdAt: Date.now(),
  });
  ensureAccount(userId, 1000);
  return res.json({ ok: true, user: publicUser(getUserById(userId)) });
});

app.post("/api/auth/login", (req, res) => {
  const username = sanitizeUsername(req.body.username);
  const password = String(req.body.password || "");
  const user = getUserByUsername(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ ok: false, error: "invalid username or password" });
  }

  ensureAccount(user.id, 1000);
  const token = createToken();
  createSession({
    token,
    userId: user.id,
    expiresAt: Date.now() + SESSION_TTL_MS,
    createdAt: Date.now(),
    clientIp: getClientIp(req),
  });
  return res.json({ ok: true, token, user: publicUser(user) });
});

app.post("/api/auth/logout", requireAuth, (req, res) => {
  deleteSession(req.auth.token);
  return res.json({ ok: true });
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  return res.json({ ok: true, user: publicUser(req.auth.user) });
});

app.patch("/api/auth/profile", requireAuth, (req, res) => {
  const email = sanitizeEmail(req.body.email);
  const name = String(req.body.name || "").trim();
  const username = sanitizeUsername(req.body.username);

  if (!email || !name || !username) {
    return res.status(400).json({ ok: false, error: "email, name, username are required" });
  }

  const foundByEmail = getUserByEmail(email);
  if (foundByEmail && foundByEmail.id !== req.auth.user.id) {
    return res.status(409).json({ ok: false, error: "email already used" });
  }
  const foundByUsername = getUserByUsername(username);
  if (foundByUsername && foundByUsername.id !== req.auth.user.id) {
    return res.status(409).json({ ok: false, error: "username already used" });
  }

  const user = updateUserProfile({ id: req.auth.user.id, email, name, username });
  return res.json({ ok: true, user: publicUser(user) });
});

app.patch("/api/auth/password", requireAuth, (req, res) => {
  const oldPassword = String(req.body.oldPassword || "");
  const newPassword = String(req.body.newPassword || "");
  const userWithHash = getUserByUsername(req.auth.user.username);
  if (!userWithHash || !verifyPassword(oldPassword, userWithHash.password_hash)) {
    return res.status(401).json({ ok: false, error: "old password is incorrect" });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ ok: false, error: "new password must be at least 6 chars" });
  }
  updateUserPassword(req.auth.user.id, hashPassword(newPassword));
  return res.json({ ok: true });
});

app.delete("/api/auth/profile", requireAuth, (req, res) => {
  deleteUserById(req.auth.user.id);
  return res.json({ ok: true });
});

app.get("/api/symbols", (_req, res) => {
  res.json({ ok: true, defaultSymbol: DEFAULT_SYMBOL, symbols: TRACKED_SYMBOLS });
});

app.get("/api/market", async (req, res) => {
  const symbol = sanitizeSymbol(req.query.symbol);
  try {
    const raw = await fetchCoinglassMarket(symbol);
    const market = normalizeMarketPayload(raw, symbol);
    insertTick(symbol, market.price, Date.now());
    await processOpenLimitOrdersForSymbol(symbol, market.price);
    return res.json({ ok: true, market });
  } catch (err) {
    const ticks = listTicks(symbol, 1);
    const fallbackPrice = ticks[0]?.price ?? 0.00001;
    insertTick(symbol, fallbackPrice, Date.now());
    await processOpenLimitOrdersForSymbol(symbol, fallbackPrice);
    return res.json({
      ok: true,
      market: { symbol, price: fallbackPrice, fundingRate: 0, openInterest: 0, volume24h: 0, change24h: 0, fallback: true, message: err.message },
    });
  }
});

app.get("/api/chart", (req, res) => {
  const symbol = sanitizeSymbol(req.query.symbol);
  const interval = sanitizeInterval(req.query.interval);
  const intervalMs = CHART_INTERVALS_MS[interval];
  const fetchLimit = Math.min(Number(req.query.limit) || 2500, 5000);
  const rows = listTicks(symbol, fetchLimit).reverse();

  const buckets = new Map();
  for (const r of rows) {
    const bucketTime = Math.floor(r.source_ts / intervalMs) * intervalMs;
    buckets.set(bucketTime, { t: bucketTime, p: r.price });
  }
  const data = [...buckets.values()].sort((a, b) => a.t - b.t).slice(-400);
  return res.json({ ok: true, symbol, interval, data });
});

app.get("/api/leaderboard", (_req, res) => {
  const rows = listLeaderboard(10).map((r) => ({ username: r.username, totalPnl: r.total_pnl || 0 }));
  return res.json({ ok: true, rows });
});

app.get("/api/orderbook", requireAuth, async (req, res) => {
  const symbol = sanitizeSymbol(req.query.symbol);
  const markPrice = await resolveCurrentPrice(symbol);
  await processOpenLimitOrdersForSymbol(symbol, markPrice);

  const synthetic = buildSyntheticOrderbook(markPrice);
  const userOrders = listOpenLimitOrdersBySymbol(symbol);
  const ownOpenOrders = listOpenLimitOrdersByUserAndSymbol(req.auth.user.id, symbol);
  const userBook = aggregateUserOrdersToBook(userOrders);

  const bidMap = new Map();
  const askMap = new Map();
  for (const b of [...synthetic.bids, ...userBook.bids]) {
    const key = b.price.toFixed(8);
    bidMap.set(key, (bidMap.get(key) || 0) + b.qty);
  }
  for (const a of [...synthetic.asks, ...userBook.asks]) {
    const key = a.price.toFixed(8);
    askMap.set(key, (askMap.get(key) || 0) + a.qty);
  }

  const bids = [...bidMap.entries()]
    .map(([price, qty]) => ({ price: Number(price), qty }))
    .sort((a, b) => b.price - a.price)
    .slice(0, 15);
  const asks = [...askMap.entries()]
    .map(([price, qty]) => ({ price: Number(price), qty }))
    .sort((a, b) => a.price - b.price)
    .slice(0, 15);

  return res.json({
    ok: true,
    symbol,
    markPrice,
    bestBid: bids[0]?.price ?? markPrice,
    bestAsk: asks[0]?.price ?? markPrice,
    bids,
    asks,
    myOpenLimitOrders: ownOpenOrders,
  });
});

app.post("/api/orders/limit", requireAuth, async (req, res) => {
  const symbol = sanitizeSymbol(req.body.symbol);
  const side = String(req.body.side || "").toLowerCase() === "sell" ? "sell" : "buy";
  const marginMode = sanitizeMarginMode(req.body.marginMode);
  const leverage = Number(req.body.leverage);
  const inputMode = sanitizeInputMode(req.body.inputMode);
  const inputAmount = Number(req.body.inputAmount);
  const limitPrice = Number(req.body.limitPrice);

  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 125) {
    return res.status(400).json({ ok: false, error: "leverage must be 1-125" });
  }
  if (!Number.isFinite(inputAmount) || inputAmount <= 0) {
    return res.status(400).json({ ok: false, error: "inputAmount must be > 0" });
  }
  if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
    return res.status(400).json({ ok: false, error: "limitPrice must be > 0" });
  }

  const qty = inputMode === "coin" ? inputAmount : inputAmount / limitPrice;
  const notional = qty * limitPrice;
  const reservedMargin = notional / leverage;

  const marginState = await calcMarginState(req.auth.user.id);
  if (reservedMargin > marginState.availableMargin) {
    return res.status(400).json({
      ok: false,
      error: `insufficient balance: available ${marginState.availableMargin.toFixed(2)}, required ${reservedMargin.toFixed(2)}`,
    });
  }

  const orderId = insertLimitOrder({
    user_id: req.auth.user.id,
    symbol,
    side,
    margin_mode: marginMode,
    leverage,
    input_mode: inputMode,
    input_amount: inputAmount,
    limit_price: limitPrice,
    notional,
    qty,
    reserved_margin: reservedMargin,
    created_at: Date.now(),
    updated_at: Date.now(),
  });

  const markPrice = await resolveCurrentPrice(symbol);
  const synthetic = buildSyntheticOrderbook(markPrice);
  const bestBid = synthetic.bids[0]?.price ?? markPrice;
  const bestAsk = synthetic.asks[0]?.price ?? markPrice;
  const isTakerCross =
    (side === "buy" && limitPrice >= bestAsk) ||
    (side === "sell" && limitPrice <= bestBid);

  const order = getOpenLimitOrderByIdForUser(orderId, req.auth.user.id);
  if (order && isTakerCross) {
    const executionPrice = order.limit_price;
    await openPositionFromOrder(order, executionPrice, "taker");
    markLimitOrderExecuted(order.id, "taker", TAKER_FEE_RATE, Date.now());
    return res.json({
      ok: true,
      executed: true,
      executionType: "taker",
      executionPrice,
      orderId,
    });
  }

  return res.json({
    ok: true,
    executed: false,
    executionType: "maker",
    orderId,
  });
});

app.get("/api/orders/limit/open", requireAuth, (req, res) => {
  const rows = listOpenLimitOrdersByUser(req.auth.user.id);
  return res.json({ ok: true, rows });
});

app.delete("/api/orders/limit/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "invalid order id" });
  }
  const row = getOpenLimitOrderByIdForUser(id, req.auth.user.id);
  if (!row) return res.status(404).json({ ok: false, error: "open limit order not found" });
  markLimitOrderCancelled(id, req.auth.user.id, Date.now());
  return res.json({ ok: true });
});

app.post("/api/position-preview", requireAuth, async (req, res) => {
  const symbol = sanitizeSymbol(req.body.symbol);
  const side = req.body.side === "short" ? "short" : "long";
  const marginMode = sanitizeMarginMode(req.body.marginMode);
  const amountUsdt = Number(req.body.amountUsdt);
  const leverage = Number(req.body.leverage);

  if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) return res.status(400).json({ ok: false, error: "amountUsdt must be > 0" });
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 125) return res.status(400).json({ ok: false, error: "leverage must be 1-125" });

  let price = Number(req.body.entryPrice);
  if (!Number.isFinite(price) || price <= 0) price = await resolveCurrentPrice(symbol);
  const core = calcPosition({ side, amountUsdt, leverage, entryPrice: price });
  const feeRate = TAKER_FEE_RATE;
  const openFee = calcFee(core.notional, feeRate);
  const estCloseFee = calcFee(core.notional, feeRate);
  return res.json({
    ok: true,
    preview: {
      ...core,
      marginMode,
      orderType: "taker",
      feeRate,
      openFee,
      estCloseFee,
      estTotalFee: openFee + estCloseFee,
    },
  });
});

app.get("/api/account", requireAuth, async (req, res) => {
  ensureAccount(req.auth.user.id, 1000);
  let openRaw = listOpenPositionsByUser(req.auth.user.id);
  let uniqueSymbols = [...new Set(openRaw.map((p) => p.symbol))];
  let priceEntries = await Promise.all(uniqueSymbols.map(async (symbol) => [symbol, await resolveCurrentPrice(symbol)]));
  let markPriceMap = Object.fromEntries(priceEntries);

  const isolatedLiquidation = liquidateIsolatedPositions(req.auth.user.id, openRaw, markPriceMap);
  if (isolatedLiquidation.liquidated) {
    openRaw = listOpenPositionsByUser(req.auth.user.id);
    uniqueSymbols = [...new Set(openRaw.map((p) => p.symbol))];
    priceEntries = await Promise.all(uniqueSymbols.map(async (symbol) => [symbol, await resolveCurrentPrice(symbol)]));
    markPriceMap = Object.fromEntries(priceEntries);
  }

  let marginState = await calcMarginState(req.auth.user.id, openRaw, markPriceMap);
  const hasOpenCross = openRaw.some((p) => p.margin_mode === "cross");
  if (hasOpenCross && marginState.balance <= 0) {
    liquidateCrossPositions(req.auth.user.id, openRaw, markPriceMap);
    openRaw = listOpenPositionsByUser(req.auth.user.id);
    uniqueSymbols = [...new Set(openRaw.map((p) => p.symbol))];
    priceEntries = await Promise.all(uniqueSymbols.map(async (symbol) => [symbol, await resolveCurrentPrice(symbol)]));
    markPriceMap = Object.fromEntries(priceEntries);
    marginState = await calcMarginState(req.auth.user.id, openRaw, markPriceMap);
  }

  const openLimitOrders = listOpenLimitOrdersByUser(req.auth.user.id);
  const closed = listClosedPositionsByUser(req.auth.user.id, 200);
  const open = enrichOpenPositions(openRaw, markPriceMap, marginState);
  const unrealizedPnl = open.reduce((sum, p) => sum + p.unrealized_pnl, 0);
  const realizedPnl = closed.reduce((sum, p) => sum + (p.realized_pnl || 0), 0);
  return res.json({
    ok: true,
    account: {
      balance: marginState.balance,
      walletBalance: marginState.walletBalance,
      usedMargin: marginState.usedMargin,
      reservedMargin: marginState.reservedMargin,
      availableMargin: marginState.availableMargin,
      realizedPnl,
      unrealizedPnl,
      equity: marginState.walletBalance + unrealizedPnl,
    },
    openPositions: open,
    openLimitOrders,
  });
});

app.patch("/api/account/balance", requireAuth, (req, res) => {
  return res.status(403).json({ ok: false, error: "balance update is admin only" });
});

app.post("/api/trades/open", requireAuth, async (req, res) => {
  const symbol = sanitizeSymbol(req.body.symbol);
  const side = req.body.side === "short" ? "short" : "long";
  const marginMode = sanitizeMarginMode(req.body.marginMode);
  const amountUsdt = Number(req.body.amountUsdt);
  const leverage = Number(req.body.leverage);
  if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) return res.status(400).json({ ok: false, error: "amountUsdt must be > 0" });
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 125) return res.status(400).json({ ok: false, error: "leverage must be 1-125" });

  let price = Number(req.body.entryPrice);
  if (!Number.isFinite(price) || price <= 0) price = await resolveCurrentPrice(symbol);
  const preview = calcPosition({ side, amountUsdt, leverage, entryPrice: price });
  const feeRate = TAKER_FEE_RATE;
  const openFee = calcFee(preview.notional, feeRate);

  const marginState = await calcMarginState(req.auth.user.id);
  const availableMargin = marginState.availableMargin;
  if (preview.initialMargin > availableMargin) {
    return res.status(400).json({
      ok: false,
      error: `insufficient balance: available ${availableMargin.toFixed(2)}, required ${preview.initialMargin.toFixed(2)}`,
    });
  }

  const id = insertPosition({
    user_id: req.auth.user.id,
    symbol,
    side,
    margin_mode: marginMode,
    order_type: "taker",
    fee_rate: feeRate,
    open_fee: openFee,
    amount_usdt: amountUsdt,
    leverage,
    qty: preview.qty,
    entry_price: preview.entryPrice,
    liquidation_price: preview.liquidationPrice,
    initial_margin: preview.initialMargin,
    opened_at: Date.now(),
  });
  return res.json({
    ok: true,
    id,
    position: {
      ...preview,
      marginMode,
      orderType: "taker",
      feeRate,
      openFee,
    },
  });
});

app.post("/api/trades/:id/close", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: "invalid trade id" });

  const position = getOpenPositionByIdForUser(id, req.auth.user.id);
  if (!position) return res.status(404).json({ ok: false, error: "open trade not found" });

  const closePrice = await resolveCurrentPrice(position.symbol);
  const grossPnl = calcPnl(position.side, position.qty, position.entry_price, closePrice);
  const closeFee = Math.abs(position.qty * closePrice) * (position.fee_rate || 0.0005);
  const totalFee = (position.open_fee || 0) + closeFee;
  const realizedPnl = grossPnl - totalFee;
  closePositionForUser(id, req.auth.user.id, closePrice, closeFee, realizedPnl, Date.now());
  const account = addBalance(req.auth.user.id, realizedPnl);
  return res.json({
    ok: true,
    closedTrade: {
      id,
      symbol: position.symbol,
      side: position.side,
      marginMode: position.margin_mode,
      orderType: position.order_type,
      entryPrice: position.entry_price,
      closePrice,
      qty: position.qty,
      grossPnl,
      totalFee,
      realizedPnl,
    },
    account,
  });
});

app.post("/api/trades/close-all", requireAuth, async (req, res) => {
  const positions = listOpenPositionsByUser(req.auth.user.id);
  if (positions.length <= 2) {
    return res.status(400).json({ ok: false, error: "close-all is available only when open positions are more than 2" });
  }

  let totalRealizedPnl = 0;
  for (const position of positions) {
    const closePrice = await resolveCurrentPrice(position.symbol);
    const grossPnl = calcPnl(position.side, position.qty, position.entry_price, closePrice);
    const closeFee = Math.abs(position.qty * closePrice) * (position.fee_rate || 0.0005);
    const totalFee = (position.open_fee || 0) + closeFee;
    const realizedPnl = grossPnl - totalFee;
    closePositionForUser(position.id, req.auth.user.id, closePrice, closeFee, realizedPnl, Date.now());
    totalRealizedPnl += realizedPnl;
  }
  const account = addBalance(req.auth.user.id, totalRealizedPnl);
  return res.json({ ok: true, closedCount: positions.length, totalRealizedPnl, account });
});

app.get("/api/trades/history", requireAuth, (req, res) => {
  const perPage = 20;
  const requestedPage = Math.max(1, Number(req.query.page) || 1);
  const total = countClosedPositionsByUser(req.auth.user.id);
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(requestedPage, totalPages);
  const rows = listClosedPositionsPageByUser(req.auth.user.id, perPage, page);
  return res.json({ ok: true, page, perPage, total, totalPages, rows });
});

app.get("/api/admin/users", requireAuth, requireAdmin, (_req, res) => {
  const users = listUsersWithBalances();
  return res.json({ ok: true, users });
});

app.post("/api/admin/users/:id/add-balance", requireAuth, requireAdmin, (req, res) => {
  const targetUserId = Number(req.params.id);
  const amount = Number(req.body.amount);
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    return res.status(400).json({ ok: false, error: "invalid user id" });
  }
  if (!Number.isFinite(amount)) {
    return res.status(400).json({ ok: false, error: "amount must be number" });
  }
  const account = addBalance(targetUserId, amount);
  return res.json({ ok: true, account });
});

async function crawlSymbol(symbol) {
  try {
    const raw = await fetchCoinglassMarket(symbol);
    const market = normalizeMarketPayload(raw, symbol);
    insertTick(symbol, market.price, Date.now());
    await processOpenLimitOrdersForSymbol(symbol, market.price);
  } catch (_err) {
    const ticks = listTicks(symbol, 1);
    const fallback = ticks[0]?.price ?? 0.00001;
    insertTick(symbol, fallback, Date.now());
    await processOpenLimitOrdersForSymbol(symbol, fallback);
  }
}

async function crawlAllSymbols() {
  await Promise.allSettled(TRACKED_SYMBOLS.map((symbol) => crawlSymbol(symbol)));
}

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  crawlAllSymbols().catch(() => null);
  setInterval(() => {
    crawlAllSymbols().catch(() => null);
  }, 15000);
});
