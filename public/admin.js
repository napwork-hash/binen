const token = localStorage.getItem("auth_token") || "";
const $ = (id) => document.getElementById(id);

async function fetchJSON(url, options = {}, requireAuth = true) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (requireAuth && !token) throw new Error("Login required");
  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(data.error || "Request failed");
  return data;
}

function fmtNum(n, max = 2) {
  if (!Number.isFinite(n)) return "-";
  return n.toLocaleString(undefined, { maximumFractionDigits: max });
}

function goLogin() {
  window.location.href = "./login.html";
}

async function loadUsers() {
  const data = await fetchJSON("/api/admin/users");
  const body = $("adminUsersBody");
  body.innerHTML = "";
  data.users.forEach((u) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td data-label="ID">${u.id}</td>
      <td data-label="Username">${u.username}</td>
      <td data-label="Name">${u.name}</td>
      <td data-label="Email">${u.email}</td>
      <td data-label="Role">${u.role}</td>
      <td data-label="Balance">${fmtNum(u.balance, 2)}</td>
      <td data-label="Add Balance"><input type="number" step="0.01" value="100" data-amount-id="${u.id}" /></td>
      <td data-label="Action"><button class="mini-btn" data-add-id="${u.id}">Add</button></td>
    `;
    body.appendChild(tr);
  });

  document.querySelectorAll("[data-add-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.addId;
      const amount = Number(document.querySelector(`[data-amount-id="${id}"]`).value);
      await fetchJSON(`/api/admin/users/${id}/add-balance`, {
        method: "POST",
        body: JSON.stringify({ amount }),
      });
      await loadUsers();
    });
  });
}

async function logout() {
  try {
    await fetchJSON("/api/auth/logout", { method: "POST", body: "{}" });
  } catch (_err) {
    // ignore
  }
  localStorage.removeItem("auth_token");
  goLogin();
}

$("logoutBtn").addEventListener("click", () =>
  logout().catch((e) =>
    Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" })
  )
);

if (!token) {
  goLogin();
} else {
  fetchJSON("/api/auth/me")
    .then((data) => {
      if (data.user.role !== "admin") {
        Swal.fire({ icon: "error", title: "Forbidden", text: "Admin only", confirmButtonColor: "#f6465d" });
        window.location.href = "./index.html";
        return;
      }
      loadUsers().catch((e) =>
        Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" })
      );
    })
    .catch((e) => {
      Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" });
      localStorage.removeItem("auth_token");
      goLogin();
    });
}
