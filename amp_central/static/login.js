document.getElementById("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const r = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "amp-central" },
    body: JSON.stringify({ user: f.user.value, password: f.password.value }),
  });
  if (r.ok) location.href = "/";
  else document.getElementById("err").textContent = await r.text();
});
