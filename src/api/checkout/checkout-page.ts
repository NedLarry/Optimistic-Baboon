const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/**
 * The hosted checkout page. It is a static shell: everything about the payment is fetched from
 * `/api/checkout/{token}` and inserted with `textContent`, so no merchant- or customer-supplied
 * text is ever interpreted as HTML. `token` must already be validated as a checkout token
 * (43 base64url characters), so it is safe inside the script string.
 */
export function renderCheckoutPage(token: string, nonce: string): string {
    const t = JSON.stringify(`/api/checkout/${token}`);
    const n = escapeHtml(nonce);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Checkout · Instantly</title>
<style nonce="${n}">
  :root { --bg:#f4f5f7; --card:#fff; --ink:#14161a; --muted:#5d6470; --line:#dfe2e7; --accent:#0b6bcb; --bad:#b42318; --good:#067647; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --card:#181b21; --ink:#eef0f3; --muted:#9aa3af; --line:#2a2f38; --accent:#4c9ff0; --bad:#f97066; --good:#47cd89; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width:420px; margin:48px auto; padding:0 16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:24px; }
  .banner { background:#fef0c7; color:#7a4a00; border-radius:8px; padding:8px 12px; font-size:13px; margin-bottom:16px; }
  .merchant { color:var(--muted); font-size:14px; }
  .amount { font-size:32px; font-weight:650; margin:4px 0 2px; font-variant-numeric:tabular-nums; }
  .meta { color:var(--muted); font-size:14px; margin-bottom:20px; overflow-wrap:anywhere; }
  label { display:block; font-size:13px; color:var(--muted); margin:12px 0 4px; }
  input { width:100%; padding:10px 12px; font:inherit; color:var(--ink); background:var(--bg); border:1px solid var(--line); border-radius:8px; }
  input:focus { outline:2px solid var(--accent); outline-offset:1px; }
  .row { display:flex; gap:12px; } .row > div { flex:1; }
  button { width:100%; margin-top:20px; padding:12px; font:inherit; font-weight:600; border:0; border-radius:8px; background:var(--accent); color:#fff; cursor:pointer; }
  button:disabled { opacity:.6; cursor:progress; }
  .link { background:none; color:var(--muted); margin-top:8px; font-weight:400; }
  .msg { margin-top:16px; font-size:14px; } .msg.bad { color:var(--bad); } .msg.good { color:var(--good); }
  .hint { margin-top:16px; font-size:12px; color:var(--muted); }
  .hint code { font-size:12px; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<main>
  <div class="card">
    <div class="banner" id="test" hidden>Test mode — no real money moves. Use a test card below.</div>
    <div class="merchant" id="merchant">Loading…</div>
    <div class="amount" id="amount"></div>
    <div class="meta" id="meta"></div>

    <form id="form" hidden autocomplete="on">
      <label for="number">Card number</label>
      <input id="number" inputmode="numeric" autocomplete="cc-number" placeholder="4242 4242 4242 4242" required>
      <div class="row">
        <div><label for="exp">Expiry (MM/YY)</label><input id="exp" inputmode="numeric" autocomplete="cc-exp" placeholder="12/30" required></div>
        <div><label for="cvv">CVV</label><input id="cvv" inputmode="numeric" autocomplete="cc-csc" placeholder="123" required></div>
      </div>
      <button id="pay" type="submit">Pay</button>
      <button id="cancel" class="link" type="button">Cancel payment</button>
    </form>

    <div class="msg" id="msg" role="status" aria-live="polite"></div>
    <div class="hint" id="cards" hidden>
      Test cards: <code>4242 4242 4242 4242</code> succeeds · <code>4000 0000 0000 0002</code> is declined ·
      <code>4000 0000 0000 9995</code> has insufficient funds · <code>4000 0000 0000 0119</code> never answers.
    </div>
  </div>
</main>
<script nonce="${n}">
(() => {
  const api = ${t};
  const $ = id => document.getElementById(id);
  const say = (text, tone) => { $("msg").textContent = text; $("msg").className = "msg " + (tone || ""); };
  const money = (minor, currency) => {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(minor / 100); }
    catch { return currency + " " + (minor / 100).toFixed(2); }
  };
  const finish = (status, message, redirectUrl) => {
    $("form").hidden = true;
    say(message, status === "Succeeded" ? "good" : (status === "Processing" ? "" : "bad"));
    if (redirectUrl) setTimeout(() => { window.location.assign(redirectUrl); }, 1500);
  };
  const problem = async res => {
    try { const p = await res.json(); return p.detail || p.title || "Something went wrong."; }
    catch { return "Something went wrong."; }
  };

  async function load() {
    const res = await fetch(api, { headers: { Accept: "application/json" } });
    if (!res.ok) { $("merchant").textContent = ""; say(await problem(res), "bad"); return; }
    const s = await res.json();
    $("merchant").textContent = s.merchantName;
    $("amount").textContent = money(s.amount, s.currency);
    $("meta").textContent = [s.description, s.customerEmail].filter(Boolean).join(" · ");
    $("test").hidden = $("cards").hidden = !s.testMode;
    $("pay").textContent = "Pay " + money(s.amount, s.currency);
    if (s.status === "Pending") { $("form").hidden = false; return; }
    const messages = { Succeeded: "This payment has been completed.", Processing: "This payment is being confirmed.",
      Failed: s.failureMessage || "This payment failed.", Abandoned: "This payment was cancelled.", Expired: "This payment has expired." };
    finish(s.status, messages[s.status] || s.status, s.redirectUrl);
  }

  $("form").addEventListener("submit", async e => {
    e.preventDefault();
    const [mm, yy] = $("exp").value.split("/").map(v => parseInt(v, 10));
    $("pay").disabled = $("cancel").disabled = true;
    say("Processing…");
    try {
      const res = await fetch(api + "/card", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ number: $("number").value, expiryMonth: mm || 0, expiryYear: yy || 0, cvv: $("cvv").value })
      });
      if (!res.ok) { say(await problem(res), "bad"); $("pay").disabled = $("cancel").disabled = false; return; }
      const r = await res.json();
      finish(r.status, r.message, r.redirectUrl);
    } catch { say("Network error. Check your connection; you have not been charged twice.", "bad"); }
  });

  $("cancel").addEventListener("click", async () => {
    $("pay").disabled = $("cancel").disabled = true;
    const res = await fetch(api + "/cancel", { method: "POST", headers: { Accept: "application/json" } });
    if (!res.ok) { say(await problem(res), "bad"); return; }
    const r = await res.json();
    finish(r.status, r.message, r.redirectUrl);
  });

  load().catch(() => say("Could not load this payment.", "bad"));
})();
</script>
</body>
</html>
`;
}
