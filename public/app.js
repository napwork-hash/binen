const state = {
  symbol: "INIT",
  market: null,
  chart: null,
  account: null,
  symbols: [],
  interval: "5m",
  historyPage: 1,
  historyTotalPages: 1,
  token: localStorage.getItem("auth_token") || "",
  user: null,
};
const $ = (id) => document.getElementById(id);
const FAST_MARKET_REFRESH_MS = 500;
const FULL_REFRESH_MS = 5000;
let marketRefreshInFlight = false;

function fmtNum(n, max = 6) {
  if (!Number.isFinite(n)) return "-";
  return n.toLocaleString(undefined, { maximumFractionDigits: max });
}

function fmtPct(n) {
  if (!Number.isFinite(n)) return "-";
  return `${n >= 0 ? "+" : ""}${n.toFixed(4)}%`;
}

function pnlClass(value) {
  return value >= 0 ? "up" : "down";
}

function showError(err) {
  console.error(err);
  const msg = err?.message || String(err);
  if (msg) {
    Swal.fire({
      icon: "error",
      title: "Error",
      text: msg,
      confirmButtonColor: "#f6465d",
    });
  }
}

function showSuccessToast(message) {
  Swal.fire({
    toast: true,
    position: "bottom-end",
    icon: "success",
    title: message,
    showConfirmButton: false,
    timer: 2200,
    timerProgressBar: true,
  });
}

async function fetchJSON(url, options = {}, requireAuth = false) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (requireAuth && !state.token) throw new Error("Please login first");

  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(data.error || "Request failed");
  return data;
}

function setAuthUi() {
  $("whoami").textContent = state.user ? `${state.user.username} (${state.user.email})` : "-";
  $("adminLink").classList.toggle("hidden", state.user?.role !== "admin");
}

function clearAccountUi() {
  $("accountBalance").textContent = "-";
  $("unrealizedPnl").textContent = "-";
  $("realizedPnl").textContent = "-";
  $("equity").textContent = "-";
  $("openTradesBody").innerHTML = "";
  $("closedTradesBody").innerHTML = "";
  $("orderbookBody").innerHTML = "";
  $("openLimitOrdersBody").innerHTML = "";
  $("historyPageInfo").textContent = "Login to see your history";
  $("closeAllBtn").classList.add("hidden");
}

async function refreshMe() {
  if (!state.token) {
    window.location.href = "./login.html";
    return;
  }
  try {
    const data = await fetchJSON("/api/auth/me", {}, true);
    state.user = data.user;
    setAuthUi();
  } catch (_err) {
    localStorage.removeItem("auth_token");
    window.location.href = "./login.html";
  }
}

async function logout() {
  try {
    await fetchJSON("/api/auth/logout", { method: "POST", body: "{}" }, true);
  } catch (_err) {
    // Ignore on forced local logout
  }
  state.token = "";
  state.user = null;
  localStorage.removeItem("auth_token");
  window.location.href = "./login.html";
}

async function loadSymbols() {
  const data = await fetchJSON("/api/symbols");
  state.symbols = data.symbols || [];
  if (!state.symbols.includes(state.symbol)) state.symbol = data.defaultSymbol || state.symbols[0] || "INIT";

  const sel = $("symbolSelect");
  sel.innerHTML = "";
  state.symbols.forEach((symbol) => {
    const opt = document.createElement("option");
    opt.value = symbol;
    opt.textContent = symbol;
    if (symbol === state.symbol) opt.selected = true;
    sel.appendChild(opt);
  });
}

async function loadMarket() {
  const data = await fetchJSON(`/api/market?symbol=${state.symbol}`);
  state.market = data.market;
  $("pairLabel").textContent = `${state.symbol}USDT Perpetual`;
  $("lastPrice").textContent = fmtNum(data.market.price, 8);
  $("chartNowPrice").textContent = fmtNum(data.market.price, 8);
  $("priceChange").textContent = fmtPct(data.market.change24h);
  $("priceChange").className = data.market.change24h >= 0 ? "up" : "down";
  $("fundingRate").textContent = fmtPct(data.market.fundingRate);
  $("openInterest").textContent = fmtNum(data.market.openInterest, 2);
  $("volume24h").textContent = fmtNum(data.market.volume24h, 2);
  if (!$("limitPrice").value) {
    $("limitPrice").value = data.market.price;
  }
}

async function loadChart() {
  const data = await fetchJSON(`/api/chart?symbol=${state.symbol}&interval=${state.interval}&limit=2500`);
  const labels = data.data.map((d) => new Date(d.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
  const prices = data.data.map((d) => d.p);

  if (!state.chart) {
    state.chart = new Chart($("priceChart"), {
      type: "line",
      data: {
        labels,
        datasets: [{ data: prices, borderColor: "#f3ba2f", backgroundColor: "rgba(243,186,47,0.16)", fill: true, pointRadius: 0, tension: 0.2 }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: "#8b98a7" }, grid: { color: "#27303b" } },
          y: { ticks: { color: "#8b98a7" }, grid: { color: "#27303b" } },
        },
      },
    });
  } else {
    state.chart.data.labels = labels;
    state.chart.data.datasets[0].data = prices;
    state.chart.update("none");
  }
}

function selectedInputMode() {
  return document.querySelector('input[name="inputMode"]:checked').value;
}

function selectedMarginMode() {
  return document.querySelector('input[name="marginMode"]:checked')?.value || "isolated";
}

function selectedLimitMarginMode() {
  return document.querySelector('input[name="limitMarginMode"]:checked')?.value || "isolated";
}

function clampLeverage(inputId) {
  let leverage = Number($(inputId).value);
  if (!Number.isFinite(leverage)) {
    throw new Error("leverage must be a number");
  }
  if (leverage > 125) leverage = 125;
  if (leverage < 1) leverage = 1;
  $(inputId).value = String(leverage);
  return leverage;
}

async function placeOrder(evt) {
  evt.preventDefault();
  const amountUsdt = Number($("amountUsdt").value);
  const leverage = clampLeverage("leverage");
  await fetchJSON(
    "/api/trades/open",
    {
      method: "POST",
      body: JSON.stringify({
        symbol: state.symbol,
        side: "long",
        marginMode: selectedMarginMode(),
        amountUsdt,
        leverage,
        entryPrice: state.market?.price,
      }),
    },
    true
  );
  showSuccessToast("Long order placed successfully");
  await Promise.all([loadAccountAndTrades(), loadLeaderboard()]);
}

async function placeShortOrder() {
  const amountUsdt = Number($("amountUsdt").value);
  const leverage = clampLeverage("leverage");
  await fetchJSON(
    "/api/trades/open",
    {
      method: "POST",
      body: JSON.stringify({
        symbol: state.symbol,
        side: "short",
        marginMode: selectedMarginMode(),
        amountUsdt,
        leverage,
        entryPrice: state.market?.price,
      }),
    },
    true
  );
  showSuccessToast("Short order placed successfully");
  await Promise.all([loadAccountAndTrades(), loadLeaderboard()]);
}

async function closeTrade(id) {
  await fetchJSON(`/api/trades/${id}/close`, { method: "POST", body: "{}" }, true);
  await Promise.all([loadAccountAndTrades(), loadLeaderboard()]);
}

async function closeAllTrades() {
  await fetchJSON("/api/trades/close-all", { method: "POST", body: JSON.stringify({}) }, true);
  await Promise.all([loadAccountAndTrades(), loadLeaderboard()]);
}

async function placeLimitOrder(evt) {
  evt.preventDefault();
  const side = evt.submitter?.dataset.limitSide || document.activeElement?.dataset?.limitSide || "buy";
  const limitPrice = Number($("limitPrice").value);
  const inputAmount = Number($("limitAmount").value);
  const leverage = clampLeverage("limitLeverage");

  const result = await fetchJSON(
    "/api/orders/limit",
    {
      method: "POST",
      body: JSON.stringify({
        symbol: state.symbol,
        side,
        inputMode: selectedInputMode(),
        inputAmount,
        limitPrice,
        leverage,
        marginMode: selectedLimitMarginMode(),
      }),
    },
    true
  );

  await loadOrderbook();
  await loadAccountAndTrades();
  if (result.executed) {
    showSuccessToast(`Limit ${side === "buy" ? "long" : "short"} executed as ${result.executionType.toUpperCase()} at ${fmtNum(result.executionPrice, 8)}`);
  } else {
    showSuccessToast(`Limit ${side === "buy" ? "long" : "short"} order placed`);
  }
}

async function cancelLimitOrder(id) {
  await fetchJSON(`/api/orders/limit/${id}`, { method: "DELETE" }, true);
  await Promise.all([loadOrderbook(), loadAccountAndTrades()]);
}

async function loadOrderbook() {
  const data = await fetchJSON(`/api/orderbook?symbol=${state.symbol}`, {}, true);
  const maxRows = Math.max(data.bids.length, data.asks.length);
  const body = $("orderbookBody");
  body.innerHTML = "";
  for (let i = 0; i < maxRows; i += 1) {
    const bid = data.bids[i];
    const ask = data.asks[i];
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td data-label="Bid Price" class="up">${bid ? fmtNum(bid.price, 8) : "-"}</td>
      <td data-label="Bid Qty">${bid ? fmtNum(bid.qty, 4) : "-"}</td>
      <td data-label="Ask Price" class="down">${ask ? fmtNum(ask.price, 8) : "-"}</td>
      <td data-label="Ask Qty">${ask ? fmtNum(ask.qty, 4) : "-"}</td>
    `;
    body.appendChild(tr);
  }

  const openLimitBody = $("openLimitOrdersBody");
  openLimitBody.innerHTML = "";
  data.myOpenLimitOrders.forEach((o) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td data-label="ID">${o.id}</td>
      <td data-label="Side" class="${o.side === "buy" ? "up" : "down"}">${o.side.toUpperCase()}</td>
      <td data-label="Mode">${o.margin_mode.toUpperCase()}</td>
      <td data-label="Input">${o.input_mode.toUpperCase()}</td>
      <td data-label="Amount">${fmtNum(o.input_amount, 6)}</td>
      <td data-label="Limit Price">${fmtNum(o.limit_price, 8)}</td>
      <td data-label="Qty">${fmtNum(o.qty, 6)}</td>
      <td data-label="Reserved">${fmtNum(o.reserved_margin, 6)}</td>
      <td data-label="Action"><button class="mini-btn" data-cancel-id="${o.id}">Cancel</button></td>
    `;
    openLimitBody.appendChild(tr);
  });
  document.querySelectorAll("[data-cancel-id]").forEach((btn) => {
    btn.addEventListener("click", () => cancelLimitOrder(btn.dataset.cancelId).catch(showError));
  });
}

async function loadAccountAndTrades() {
  if (!state.token) return clearAccountUi();

  const data = await fetchJSON(`/api/account?symbol=${state.symbol}`, {}, true);
  state.account = data.account;

  $("accountBalance").textContent = fmtNum(data.account.balance, 2);
  $("unrealizedPnl").textContent = fmtNum(data.account.unrealizedPnl, 4);
  $("realizedPnl").textContent = fmtNum(data.account.realizedPnl, 4);
  $("equity").textContent = `${fmtNum(data.account.equity, 4)} (Avail: ${fmtNum(data.account.availableMargin, 2)})`;
  $("unrealizedPnl").className = pnlClass(data.account.unrealizedPnl);
  $("realizedPnl").className = pnlClass(data.account.realizedPnl);
  $("equity").className = pnlClass(data.account.unrealizedPnl);

  const openBody = $("openTradesBody");
  openBody.innerHTML = "";
  $("closeAllBtn").classList.toggle("hidden", data.openPositions.length <= 2);
  data.openPositions.forEach((o) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td data-label="ID">${o.id}</td>
      <td data-label="Coin">${o.symbol}</td>
      <td data-label="Side" class="${o.side === "long" ? "up" : "down"}">${o.side.toUpperCase()}</td>
      <td data-label="Mode">${(o.margin_mode || "isolated").toUpperCase()}</td>
      <td data-label="Type">${(o.order_type || "taker").toUpperCase()}</td>
      <td data-label="Amount">${fmtNum(o.amount_usdt, 2)}</td>
      <td data-label="Lev">${o.leverage}x</td>
      <td data-label="Total">${fmtNum(o.amount_usdt * o.leverage, 2)}</td>
      <td data-label="Entry">${fmtNum(o.entry_price, 8)}</td>
      <td data-label="Mark">${fmtNum(o.mark_price, 8)}</td>
      <td data-label="Unrealized" class="${pnlClass(o.unrealized_pnl)}">${fmtNum(o.unrealized_pnl, 6)}</td>
      <td data-label="ROI" class="${pnlClass(o.roi_pct)}">${fmtPct(o.roi_pct)}</td>
      <td data-label="Liquidation">${fmtNum(o.liquidation_price, 8)}</td>
      <td data-label="Time">${new Date(o.opened_at).toLocaleString()}</td>
      <td data-label="Action"><button class="mini-btn" data-close-id="${o.id}">Close</button></td>
    `;
    openBody.appendChild(tr);
  });

  document.querySelectorAll("[data-close-id]").forEach((btn) => {
    btn.addEventListener("click", () => closeTrade(btn.dataset.closeId).catch(showError));
  });

  const history = await fetchJSON(`/api/trades/history?page=${state.historyPage}`, {}, true);
  state.historyPage = history.page;
  state.historyTotalPages = history.totalPages;
  $("historyPageInfo").textContent = `Page ${history.page} / ${history.totalPages} (${history.total} trades)`;
  $("prevHistoryBtn").disabled = history.page <= 1;
  $("nextHistoryBtn").disabled = history.page >= history.totalPages;

  const closedBody = $("closedTradesBody");
  closedBody.innerHTML = "";
  history.rows.forEach((p) => {
    const roi = p.amount_usdt ? ((p.realized_pnl || 0) / p.amount_usdt) * 100 : 0;
    const totalFee = (p.open_fee || 0) + (p.close_fee || 0);
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td data-label="ID">${p.id}</td>
      <td data-label="Coin">${p.symbol}</td>
      <td data-label="Side" class="${p.side === "long" ? "up" : "down"}">${p.side.toUpperCase()}</td>
      <td data-label="Mode">${(p.margin_mode || "isolated").toUpperCase()}</td>
      <td data-label="Type">${(p.order_type || "taker").toUpperCase()}</td>
      <td data-label="Margin">${fmtNum(p.amount_usdt, 2)}</td>
      <td data-label="Lev">${p.leverage}x</td>
      <td data-label="Total">${fmtNum(p.amount_usdt * p.leverage, 2)}</td>
      <td data-label="Entry">${fmtNum(p.entry_price, 8)}</td>
      <td data-label="Close">${fmtNum(p.close_price, 8)}</td>
      <td data-label="PnL" class="${pnlClass(p.realized_pnl || 0)}">${fmtNum(p.realized_pnl || 0, 6)}</td>
      <td data-label="ROI" class="${pnlClass(roi)}">${fmtPct(roi)}</td>
      <td data-label="Fees">${fmtNum(totalFee, 6)}</td>
      <td data-label="Opened">${new Date(p.opened_at).toLocaleString()}</td>
      <td data-label="Closed">${new Date(p.closed_at).toLocaleString()}</td>
    `;
    closedBody.appendChild(tr);
  });
}

async function loadLeaderboard() {
  const data = await fetchJSON("/api/leaderboard");
  const body = $("leaderboardBody");
  body.innerHTML = "";
  data.rows.forEach((r, i) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td data-label="Rank">${i + 1}</td>
      <td data-label="Username">${r.username}</td>
      <td data-label="Total PnL" class="${pnlClass(r.totalPnl)}">${fmtNum(r.totalPnl, 4)}</td>
    `;
    body.appendChild(tr);
  });
}

async function refreshAll() {
  await loadMarket();
  await Promise.all([loadChart(), loadLeaderboard()]);
  if (state.token) await Promise.all([loadAccountAndTrades(), loadOrderbook()]);
  if (state.market?.price && !$("limitPrice").value) {
    $("limitPrice").value = state.market.price;
  }
}

async function changeSymbol(symbol) {
  state.symbol = symbol;
  state.market = null;
  await refreshAll();
}

async function changeInterval(interval) {
  state.interval = interval;
  await loadChart();
}

async function changeHistoryPage(nextPage) {
  const page = Math.max(1, Math.min(nextPage, state.historyTotalPages));
  state.historyPage = page;
  await loadAccountAndTrades();
}

$("logoutBtn").addEventListener("click", () => logout().catch(showError));
$("placeShortBtn").addEventListener("click", () => placeShortOrder().catch(showError));
$("tradeForm").addEventListener("submit", (e) => placeOrder(e).catch(showError));
$("limitForm").addEventListener("submit", (e) => placeLimitOrder(e).catch(showError));
$("closeAllBtn").addEventListener("click", () => closeAllTrades().catch(showError));
$("symbolSelect").addEventListener("change", (e) => changeSymbol(e.target.value).catch(showError));
$("intervalSelect").addEventListener("change", (e) => changeInterval(e.target.value).catch(showError));
$("prevHistoryBtn").addEventListener("click", () => changeHistoryPage(state.historyPage - 1).catch(showError));
$("nextHistoryBtn").addEventListener("click", () => changeHistoryPage(state.historyPage + 1).catch(showError));
$("leverage").addEventListener("change", () => {
  try {
    clampLeverage("leverage");
  } catch (_err) {
    // ignore until submit validation
  }
});
$("limitLeverage").addEventListener("change", () => {
  try {
    clampLeverage("limitLeverage");
  } catch (_err) {
    // ignore until submit validation
  }
});

async function boot() {
  await refreshMe();
  setAuthUi();
  await loadSymbols();
  await refreshAll();
}

boot().catch(showError);
setInterval(() => {
  if (marketRefreshInFlight) return;
  marketRefreshInFlight = true;
  loadMarket()
    .then(() => {
      if (state.market?.price && !$("limitPrice").value) {
        $("limitPrice").value = state.market.price;
      }
    })
    .catch(console.error)
    .finally(() => {
      marketRefreshInFlight = false;
    });
}, FAST_MARKET_REFRESH_MS);

setInterval(() => {
  refreshAll().catch(console.error);
}, FULL_REFRESH_MS);
