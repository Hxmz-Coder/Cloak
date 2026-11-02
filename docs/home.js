// Home page: the intro (once per visit) and the looping pill demo.

const root = document.documentElement;
const intro = document.getElementById("intro");

function finishIntro() {
  if (root.classList.contains("ready")) return;
  try { sessionStorage.setItem("cloak-intro", "1"); } catch {}
  intro.classList.add("leaving");
  setTimeout(() => root.classList.add("ready"), 350);
  setTimeout(() => intro.remove(), 1100);
}
if (root.classList.contains("no-intro") || matchMedia("(prefers-reduced-motion: reduce)").matches) {
  intro.remove();
  root.classList.add("ready");
} else {
  const t = setTimeout(finishIntro, 2900);
  const skip = () => { clearTimeout(t); finishIntro(); };
  intro.addEventListener("click", skip);
  addEventListener("keydown", skip, { once: true });
}

// The pill demo: closed, then a question and answer, then a notification, and again.
const pill = document.getElementById("pill");
const typed = document.getElementById("typed");
const answer = document.getElementById("answer");
const examples = [
  ["what's the derivative of x²?", "2x."],
  ["summarize this email in one line", "Your landlord is fixing the heater Thursday, 9 to 11 AM."],
  ["translate \"see you tomorrow\" to Spanish", "Hasta mañana."],
];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const state = (s) => (pill.className = "demo-pill " + s);

async function typeOut(el, text, speed) {
  el.textContent = "";
  for (const ch of text) { el.textContent += ch; await wait(speed); }
}
async function loop() {
  for (let i = 0; ; i = (i + 1) % examples.length) {
    const [q, a] = examples[i];
    state("closed");
    typed.textContent = ""; answer.textContent = "";
    await wait(2000);
    state("chat");
    await wait(600);
    await typeOut(typed, q, 45);
    await wait(500);
    await typeOut(answer, a, 22);
    await wait(2600);
    state("closed");
    await wait(1600);
    if (i === 0) { state("notify"); await wait(3200); }
  }
}
state("closed");
loop();
