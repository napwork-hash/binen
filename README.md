# Futures Trading Web App (Coinglass + SQLite)

Binance-style futures simulator with:
- Auth: register/login/logout (email, name, username, password)
- Dedicated pages: `login.html`, `register.html`
- Unique username and email
- Role system: `user` and `admin`
- User-scoped account balance, positions, trades, and history
- Trade open checks available balance (reject if not enough margin)
- Margin modes: `isolated` and `cross`
- Fees applied to net PnL:
  - Maker: `0.02%`
  - Taker: `0.05%`
- Maker/taker is automatic (not manually selected in UI)
- Orderbook + limit orders:
  - limit buy / limit sell
  - input by coin qty or value (USDT)
  - resting orders execute as maker
  - crossing book executes as taker
- Closed history includes ROI and total fees
- Profile page for editing, password change, or deleting account
- Admin dashboard page for adding balance to users
- Leaderboard top 10 users by realized PnL
- Coinglass market feed and background multi-coin crawler
- Chart interval dropdown: `1m`, `5m`, `10m`, `15m`, `1h`, `4h`, `6h`, `12h`
- Closed trade history pagination: 20 rows per page

## Run

```bash
npm install
npm start
```

Open:
- Trading page: `http://localhost:3000`
- Login page: `http://localhost:3000/login.html`
- Register page: `http://localhost:3000/register.html`
- Profile page: `http://localhost:3000/profile.html`
- Admin page: `http://localhost:3000/admin.html`

## Environment

- `COINGLASS_API_KEY` (optional)
- `PORT` (default `3000`)
- `API_IP_WHITELIST` (default `127.0.0.1`) - comma-separated allowed IPs for `/api`; use `*` or `all` to allow all IPs
- `LOCAL_ONLY_API` (legacy fallback, default `true`) - used only when `API_IP_WHITELIST` is not set

## Main API

Auth:
- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `PATCH /api/auth/profile`
- `PATCH /api/auth/password`
- `DELETE /api/auth/profile`

Market:
- `GET /api/symbols`
- `GET /api/market?symbol=INIT`
- `GET /api/chart?symbol=INIT&interval=5m&limit=2500`
- `GET /api/leaderboard`
- `GET /api/orderbook?symbol=INIT`
- `POST /api/orders/limit`
- `GET /api/orders/limit/open`
- `DELETE /api/orders/limit/:id`

Admin:
- `GET /api/admin/users` (admin only)
- `POST /api/admin/users/:id/add-balance` (admin only)

Trading (auth required):
- `POST /api/position-preview`
- `GET /api/account`
- `PATCH /api/account/balance`
- `POST /api/trades/open`
- `POST /api/trades/:id/close`
- `POST /api/trades/close-all` (when open positions > 2)
- `GET /api/trades/history?page=1`

Database file: `trading.db`.

Default seeded admin account:
- Username: `admin`
- Password: `admin123`

Security note:
- API requests are restricted to local IP by default. Configure `API_IP_WHITELIST` to allow specific IPs, or set `API_IP_WHITELIST=*` to allow all IPs.
- Auth sessions are bound to login IP. Reusing token from another IP returns unauthorized.
