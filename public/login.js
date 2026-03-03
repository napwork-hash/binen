const $ = (id) => document.getElementById(id);

if (localStorage.getItem("auth_token")) {
  window.location.href = "./index.html";
}

async function fetchJSON(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(data.error || "Request failed");
  return data;
}

async function login() {
  const username = $("loginUsername").value.trim();
  const password = $("loginPassword").value;
  const data = await fetchJSON("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  localStorage.setItem("auth_token", data.token);
  window.location.href = "./index.html";
}

$("loginBtn").addEventListener("click", () => {
  login().catch((err) =>
    Swal.fire({
      icon: "error",
      title: "Login Failed",
      text: err.message,
      confirmButtonColor: "#f6465d",
    })
  );
});
