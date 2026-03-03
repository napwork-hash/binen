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

async function register() {
  const email = $("regEmail").value.trim();
  const name = $("regName").value.trim();
  const username = $("regUsername").value.trim();
  const password = $("regPassword").value;

  await fetchJSON("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, name, username, password }),
  });
  await Swal.fire({
    icon: "success",
    title: "Success",
    text: "Register success",
    confirmButtonColor: "#4b7cff",
  });
  window.location.href = "./login.html";
}

$("registerBtn").addEventListener("click", () => {
  register().catch((err) =>
    Swal.fire({
      icon: "error",
      title: "Register Failed",
      text: err.message,
      confirmButtonColor: "#f6465d",
    })
  );
});
