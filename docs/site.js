// Cloak website: menu, scroll reveals, install tabs and the waitlist form.

// Paste your Formspree form ID here (the part after formspree.io/f/, for example "xyzabcde").
// Until it's set, the form says the waitlist isn't open yet instead of pretending to save.
const FORMSPREE_ID = "";

// Phone menu
const nav = document.querySelector(".nav");
document.querySelector(".menu-btn")?.addEventListener("click", () => nav.classList.toggle("open"));

// Fade sections in as they scroll into view
const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
}, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

// Windows / Mac tabs (install page). Picks the visitor's own system first; #mac or #windows in the link wins.
const tabs = document.querySelectorAll("[data-os-tab]");
if (tabs.length) {
  const show = (os) => {
    tabs.forEach((t) => t.setAttribute("aria-selected", t.dataset.osTab === os));
    document.querySelectorAll("[data-os]").forEach((p) => (p.hidden = p.dataset.os !== os));
  };
  tabs.forEach((t) => t.addEventListener("click", () => { show(t.dataset.osTab); history.replaceState(null, "", "#" + t.dataset.osTab); }));
  const hash = location.hash.slice(1);
  show(hash === "mac" || hash === "windows" ? hash : /Mac/i.test(navigator.platform || navigator.userAgent) ? "mac" : "windows");
}

// Copy buttons on code lines
document.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1400); } catch {}
}));

// Waitlist
const form = document.querySelector("#waitlist-form");
if (form) {
  const premium = form.querySelector("#premium");
  const gh = form.querySelector("#github-field");
  const sync = () => { gh.hidden = !premium.checked; form.querySelector("#github").required = premium.checked; };
  premium.addEventListener("change", sync);
  if (new URLSearchParams(location.search).get("plan") === "early") premium.checked = true;
  sync();

  const status = form.querySelector(".form-status");
  const say = (text, kind) => { status.textContent = text; status.dataset.kind = kind; };
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!FORMSPREE_ID) return say("The waitlist isn't open yet. Check back soon.", "error");
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    say("Joining…", "busy");
    try {
      const data = new FormData(form);
      data.set("plan", premium.checked ? "Premium early access (50% off)" : "Free waitlist");
      const r = await fetch(`https://formspree.io/f/${FORMSPREE_ID}`, { method: "POST", body: data, headers: { Accept: "application/json" } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).errors?.[0]?.message || "Something went wrong.");
      form.hidden = true;
      document.querySelector("#joined").hidden = false;
      document.querySelector("#joined-early").hidden = !premium.checked;
    } catch (e) {
      say(`Couldn't join: ${e.message} Try again in a moment.`, "error");
    } finally { btn.disabled = false; }
  });
}
