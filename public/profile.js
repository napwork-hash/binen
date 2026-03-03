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

function goLogin() {
  window.location.href = "./login.html";
}

async function loadProfile() {
  const data = await fetchJSON("/api/auth/me");
  $("profileEmail").value = data.user.email;
  $("profileName").value = data.user.name;
  $("profileUsername").value = data.user.username;
}

async function saveProfile() {
  const email = $("profileEmail").value.trim();
  const name = $("profileName").value.trim();
  const username = $("profileUsername").value.trim();
  await fetchJSON("/api/auth/profile", {
    method: "PATCH",
    body: JSON.stringify({ email, name, username }),
  });
  await Swal.fire({
    icon: "success",
    title: "Updated",
    text: "Profile updated",
    confirmButtonColor: "#4b7cff",
  });
}

async function deleteAccount() {
  const confirm = await Swal.fire({
    icon: "warning",
    title: "Delete account permanently?",
    text: "This action cannot be undone.",
    showCancelButton: true,
    confirmButtonText: "Delete",
    confirmButtonColor: "#f6465d",
  });
  if (!confirm.isConfirmed) return;
  await fetchJSON("/api/auth/profile", { method: "DELETE", body: "{}" });
  localStorage.removeItem("auth_token");
  await Swal.fire({
    icon: "success",
    title: "Deleted",
    text: "Account deleted",
    confirmButtonColor: "#4b7cff",
  });
  goLogin();
}

async function changePassword() {
  const oldPassword = $("oldPassword").value;
  const newPassword = $("newPassword").value;
  await fetchJSON("/api/auth/password", {
    method: "PATCH",
    body: JSON.stringify({ oldPassword, newPassword }),
  });
  $("oldPassword").value = "";
  $("newPassword").value = "";
  await Swal.fire({
    icon: "success",
    title: "Updated",
    text: "Password changed",
    confirmButtonColor: "#4b7cff",
  });
}

async function logout() {
  try {
    await fetchJSON("/api/auth/logout", { method: "POST", body: "{}" });
  } catch (_err) {
    // Ignore
  }
  localStorage.removeItem("auth_token");
  goLogin();
}

$("saveProfileBtn").addEventListener("click", () =>
  saveProfile().catch((e) =>
    Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" })
  )
);
$("changePasswordBtn").addEventListener("click", () =>
  changePassword().catch((e) =>
    Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" })
  )
);
$("deleteAccountBtn").addEventListener("click", () =>
  deleteAccount().catch((e) =>
    Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" })
  )
);
$("logoutBtn").addEventListener("click", () =>
  logout().catch((e) =>
    Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" })
  )
);

if (!token) {
  goLogin();
} else {
  loadProfile().catch((e) => {
    Swal.fire({ icon: "error", title: "Error", text: e.message, confirmButtonColor: "#f6465d" });
    localStorage.removeItem("auth_token");
    goLogin();
  });
}
