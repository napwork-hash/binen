const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const dbPath = path.join(process.cwd(), "trading.db");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS market_ticks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    price REAL NOT NULL,
    source_ts INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS user_accounts (
    user_id INTEGER PRIMARY KEY,
    balance REAL NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 1,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    amount_usdt REAL NOT NULL,
    leverage INTEGER NOT NULL,
    qty REAL NOT NULL,
    entry_price REAL NOT NULL,
    liquidation_price REAL NOT NULL,
    initial_margin REAL NOT NULL,
    status TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER,
    close_price REAL,
    realized_pnl REAL
  );

  CREATE TABLE IF NOT EXISTS limit_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    margin_mode TEXT NOT NULL,
    leverage INTEGER NOT NULL,
    input_mode TEXT NOT NULL,
    input_amount REAL NOT NULL,
    limit_price REAL NOT NULL,
    notional REAL NOT NULL,
    qty REAL NOT NULL,
    reserved_margin REAL NOT NULL,
    status TEXT NOT NULL,
    execution_type TEXT,
    fee_rate REAL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    executed_at INTEGER
  );
`);

function ensureColumn(tableName, columnName, sqlDefinition) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = columns.some((c) => c.name === columnName);
  if (!exists) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${sqlDefinition}`);
  }
}

ensureColumn("positions", "user_id", "user_id INTEGER NOT NULL DEFAULT 1");
ensureColumn("users", "role", "role TEXT NOT NULL DEFAULT 'user'");
ensureColumn("sessions", "client_ip", "client_ip TEXT NOT NULL DEFAULT ''");
ensureColumn("positions", "margin_mode", "margin_mode TEXT NOT NULL DEFAULT 'isolated'");
ensureColumn("positions", "order_type", "order_type TEXT NOT NULL DEFAULT 'taker'");
ensureColumn("positions", "fee_rate", "fee_rate REAL NOT NULL DEFAULT 0.0005");
ensureColumn("positions", "open_fee", "open_fee REAL NOT NULL DEFAULT 0");
ensureColumn("positions", "close_fee", "close_fee REAL");

const insertTickStmt = db.prepare(
  `INSERT INTO market_ticks (symbol, price, source_ts) VALUES (?, ?, ?)`
);
const listTicksStmt = db.prepare(
  `SELECT symbol, price, source_ts
   FROM market_ticks
   WHERE symbol = ?
   ORDER BY source_ts DESC
   LIMIT ?`
);

const createUserStmt = db.prepare(
  `INSERT INTO users (email, name, username, password_hash, role, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`
);
const getUserByUsernameStmt = db.prepare(
  `SELECT id, email, name, username, role, password_hash, created_at
   FROM users WHERE username = ?`
);
const getUserByEmailStmt = db.prepare(
  `SELECT id, email, name, username, role, password_hash, created_at
   FROM users WHERE email = ?`
);
const getUserByIdStmt = db.prepare(
  `SELECT id, email, name, username, role, created_at FROM users WHERE id = ?`
);
const updateUserStmt = db.prepare(
  `UPDATE users SET email = ?, name = ?, username = ? WHERE id = ?`
);
const updateUserPasswordStmt = db.prepare(
  `UPDATE users SET password_hash = ? WHERE id = ?`
);
const deleteUserStmt = db.prepare(`DELETE FROM users WHERE id = ?`);
const setUserRoleStmt = db.prepare(`UPDATE users SET role = ? WHERE id = ?`);
const listUsersWithBalancesStmt = db.prepare(
  `SELECT u.id, u.email, u.name, u.username, u.role, u.created_at, COALESCE(a.balance, 0) AS balance
   FROM users u
   LEFT JOIN user_accounts a ON a.user_id = u.id
   ORDER BY u.created_at DESC`
);

const createSessionStmt = db.prepare(
  `INSERT INTO sessions (token, user_id, expires_at, created_at, client_ip)
   VALUES (?, ?, ?, ?, ?)`
);
const getSessionStmt = db.prepare(
  `SELECT token, user_id, expires_at, created_at, client_ip FROM sessions WHERE token = ?`
);
const deleteSessionStmt = db.prepare(`DELETE FROM sessions WHERE token = ?`);
const deleteSessionsByUserStmt = db.prepare(`DELETE FROM sessions WHERE user_id = ?`);

const getAccountByUserStmt = db.prepare(
  `SELECT user_id, balance FROM user_accounts WHERE user_id = ?`
);
const insertAccountStmt = db.prepare(
  `INSERT OR IGNORE INTO user_accounts (user_id, balance) VALUES (?, ?)`
);
const updateBalanceStmt = db.prepare(
  `UPDATE user_accounts SET balance = ? WHERE user_id = ?`
);
const addBalanceStmt = db.prepare(
  `UPDATE user_accounts SET balance = balance + ? WHERE user_id = ?`
);

const insertPositionStmt = db.prepare(
  `INSERT INTO positions
   (user_id, symbol, side, margin_mode, order_type, fee_rate, open_fee, amount_usdt, leverage, qty, entry_price, liquidation_price, initial_margin, status, opened_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
);
const listOpenPositionsByUserStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, order_type, fee_rate, open_fee, amount_usdt, leverage, qty, entry_price, liquidation_price, initial_margin, status, opened_at
   FROM positions
   WHERE status = 'open' AND user_id = ?
   ORDER BY opened_at DESC`
);
const getOpenPositionByIdForUserStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, order_type, fee_rate, open_fee, amount_usdt, leverage, qty, entry_price, liquidation_price, initial_margin, status, opened_at
   FROM positions
   WHERE id = ? AND user_id = ? AND status = 'open'`
);
const closePositionForUserStmt = db.prepare(
  `UPDATE positions
   SET status = 'closed', closed_at = ?, close_price = ?, close_fee = ?, realized_pnl = ?
   WHERE id = ? AND user_id = ? AND status = 'open'`
);
const listClosedPositionsByUserStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, order_type, fee_rate, open_fee, close_fee, amount_usdt, leverage, qty, entry_price, close_price, realized_pnl, opened_at, closed_at
   FROM positions
   WHERE status = 'closed' AND user_id = ?
   ORDER BY closed_at DESC
   LIMIT ?`
);
const listClosedPositionsPageByUserStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, order_type, fee_rate, open_fee, close_fee, amount_usdt, leverage, qty, entry_price, close_price, realized_pnl, opened_at, closed_at
   FROM positions
   WHERE status = 'closed' AND user_id = ?
   ORDER BY closed_at DESC
   LIMIT ? OFFSET ?`
);
const getOpenInitialMarginSumByUserStmt = db.prepare(
  `SELECT COALESCE(SUM(initial_margin), 0) AS used_margin
   FROM positions
   WHERE status = 'open' AND user_id = ?`
);
const countClosedPositionsByUserStmt = db.prepare(
  `SELECT COUNT(*) AS total
   FROM positions
   WHERE status = 'closed' AND user_id = ?`
);
const insertLimitOrderStmt = db.prepare(
  `INSERT INTO limit_orders
   (user_id, symbol, side, margin_mode, leverage, input_mode, input_amount, limit_price, notional, qty, reserved_margin, status, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
);
const listOpenLimitOrdersByUserStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, leverage, input_mode, input_amount, limit_price, notional, qty, reserved_margin, status, created_at, updated_at
   FROM limit_orders
   WHERE user_id = ? AND status = 'open'
   ORDER BY created_at DESC`
);
const listOpenLimitOrdersByUserAndSymbolStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, leverage, input_mode, input_amount, limit_price, notional, qty, reserved_margin, status, created_at, updated_at
   FROM limit_orders
   WHERE user_id = ? AND symbol = ? AND status = 'open'
   ORDER BY created_at DESC`
);
const listOpenLimitOrdersBySymbolStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, leverage, input_mode, input_amount, limit_price, notional, qty, reserved_margin, status, created_at, updated_at
   FROM limit_orders
   WHERE symbol = ? AND status = 'open'
   ORDER BY created_at ASC`
);
const getOpenLimitOrderByIdForUserStmt = db.prepare(
  `SELECT id, user_id, symbol, side, margin_mode, leverage, input_mode, input_amount, limit_price, notional, qty, reserved_margin, status, created_at, updated_at
   FROM limit_orders
   WHERE id = ? AND user_id = ? AND status = 'open'`
);
const markLimitOrderExecutedStmt = db.prepare(
  `UPDATE limit_orders
   SET status = 'executed', execution_type = ?, fee_rate = ?, updated_at = ?, executed_at = ?
   WHERE id = ? AND status = 'open'`
);
const markLimitOrderCancelledStmt = db.prepare(
  `UPDATE limit_orders
   SET status = 'cancelled', updated_at = ?
   WHERE id = ? AND user_id = ? AND status = 'open'`
);
const sumOpenReservedMarginByUserStmt = db.prepare(
  `SELECT COALESCE(SUM(reserved_margin), 0) AS reserved
   FROM limit_orders
   WHERE user_id = ? AND status = 'open'`
);
const listLeaderboardStmt = db.prepare(
  `SELECT u.username, COALESCE(SUM(p.realized_pnl), 0) AS total_pnl
   FROM users u
   LEFT JOIN positions p ON p.user_id = u.id AND p.status = 'closed'
   GROUP BY u.id
   ORDER BY total_pnl DESC
   LIMIT ?`
);

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function ensureDefaultAdmin() {
  const adminUsername = "admin";
  const existing = getUserByUsernameStmt.get(adminUsername);
  if (existing) {
    if (existing.role !== "admin") {
      setUserRoleStmt.run("admin", existing.id);
    }
    insertAccountStmt.run(existing.id, 1000);
    return existing.id;
  }
  const now = Date.now();
  const passwordHash = hashPassword("admin123");
  const result = createUserStmt.run(
    "admin@local",
    "Administrator",
    adminUsername,
    passwordHash,
    "admin",
    now
  );
  insertAccountStmt.run(result.lastInsertRowid, 1000);
  return result.lastInsertRowid;
}

ensureDefaultAdmin();

function insertTick(symbol, price, timestamp) {
  insertTickStmt.run(symbol, price, timestamp);
}

function listTicks(symbol, limit = 200) {
  return listTicksStmt.all(symbol, limit);
}

function createUser({ email, name, username, passwordHash, role = "user", createdAt }) {
  const result = createUserStmt.run(email, name, username, passwordHash, role, createdAt);
  return result.lastInsertRowid;
}

function getUserByUsername(username) {
  return getUserByUsernameStmt.get(username);
}

function getUserByEmail(email) {
  return getUserByEmailStmt.get(email);
}

function getUserById(id) {
  return getUserByIdStmt.get(id);
}

function updateUserProfile({ id, email, name, username }) {
  updateUserStmt.run(email, name, username, id);
  return getUserById(id);
}

function deleteUserById(id) {
  deleteSessionsByUserStmt.run(id);
  deleteUserStmt.run(id);
}

function updateUserPassword(id, passwordHash) {
  updateUserPasswordStmt.run(passwordHash, id);
}

function createSession({ token, userId, expiresAt, createdAt, clientIp }) {
  createSessionStmt.run(token, userId, expiresAt, createdAt, clientIp);
}

function getSession(token) {
  return getSessionStmt.get(token);
}

function deleteSession(token) {
  deleteSessionStmt.run(token);
}

function ensureAccount(userId, initialBalance = 1000) {
  insertAccountStmt.run(userId, initialBalance);
  return getAccountByUserStmt.get(userId);
}

function getAccountByUser(userId) {
  return getAccountByUserStmt.get(userId);
}

function updateBalance(userId, balance) {
  ensureAccount(userId);
  updateBalanceStmt.run(balance, userId);
  return getAccountByUser(userId);
}

function addBalance(userId, delta) {
  ensureAccount(userId);
  addBalanceStmt.run(delta, userId);
  return getAccountByUser(userId);
}

function insertPosition(position) {
  const result = insertPositionStmt.run(
    position.user_id,
    position.symbol,
    position.side,
    position.margin_mode,
    position.order_type,
    position.fee_rate,
    position.open_fee,
    position.amount_usdt,
    position.leverage,
    position.qty,
    position.entry_price,
    position.liquidation_price,
    position.initial_margin,
    position.opened_at
  );
  return result.lastInsertRowid;
}

function listOpenPositionsByUser(userId) {
  return listOpenPositionsByUserStmt.all(userId);
}

function getOpenPositionByIdForUser(id, userId) {
  return getOpenPositionByIdForUserStmt.get(id, userId);
}

function closePositionForUser(id, userId, closePrice, closeFee, realizedPnl, closedAt) {
  return closePositionForUserStmt.run(closedAt, closePrice, closeFee, realizedPnl, id, userId);
}

function listClosedPositionsByUser(userId, limit = 200) {
  return listClosedPositionsByUserStmt.all(userId, limit);
}

function listClosedPositionsPageByUser(userId, limit = 20, page = 1) {
  const safeLimit = Math.max(1, limit);
  const safePage = Math.max(1, page);
  const offset = (safePage - 1) * safeLimit;
  return listClosedPositionsPageByUserStmt.all(userId, safeLimit, offset);
}

function countClosedPositionsByUser(userId) {
  return countClosedPositionsByUserStmt.get(userId).total;
}

function getOpenInitialMarginSumByUser(userId) {
  return getOpenInitialMarginSumByUserStmt.get(userId).used_margin;
}

function listLeaderboard(limit = 10) {
  return listLeaderboardStmt.all(Math.max(1, limit));
}

function listUsersWithBalances() {
  return listUsersWithBalancesStmt.all();
}

function insertLimitOrder(order) {
  const result = insertLimitOrderStmt.run(
    order.user_id,
    order.symbol,
    order.side,
    order.margin_mode,
    order.leverage,
    order.input_mode,
    order.input_amount,
    order.limit_price,
    order.notional,
    order.qty,
    order.reserved_margin,
    order.created_at,
    order.updated_at
  );
  return result.lastInsertRowid;
}

function listOpenLimitOrdersByUser(userId) {
  return listOpenLimitOrdersByUserStmt.all(userId);
}

function listOpenLimitOrdersByUserAndSymbol(userId, symbol) {
  return listOpenLimitOrdersByUserAndSymbolStmt.all(userId, symbol);
}

function listOpenLimitOrdersBySymbol(symbol) {
  return listOpenLimitOrdersBySymbolStmt.all(symbol);
}

function getOpenLimitOrderByIdForUser(id, userId) {
  return getOpenLimitOrderByIdForUserStmt.get(id, userId);
}

function markLimitOrderExecuted(id, executionType, feeRate, now) {
  return markLimitOrderExecutedStmt.run(executionType, feeRate, now, now, id);
}

function markLimitOrderCancelled(id, userId, now) {
  return markLimitOrderCancelledStmt.run(now, id, userId);
}

function sumOpenReservedMarginByUser(userId) {
  return sumOpenReservedMarginByUserStmt.get(userId).reserved;
}

module.exports = {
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
  listLeaderboard,
  listUsersWithBalances,
  insertLimitOrder,
  listOpenLimitOrdersByUser,
  listOpenLimitOrdersByUserAndSymbol,
  listOpenLimitOrdersBySymbol,
  getOpenLimitOrderByIdForUser,
  markLimitOrderExecuted,
  markLimitOrderCancelled,
  sumOpenReservedMarginByUser,
};
