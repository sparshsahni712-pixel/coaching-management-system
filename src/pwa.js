// PWA: registers the service worker and shows a small "Install app" button.
// Imported once from main.jsx. Plain DOM so it never interferes with the React app.

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* installability is optional; the app still works */ });
  });
}

const standalone = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
const dismissedKey = "pwa-install-dismissed";
let deferredPrompt = null;

function banner(text, actionLabel, onAction) {
  if (document.getElementById("pwa-install")) return;
  const box = document.createElement("div");
  box.id = "pwa-install";
  box.setAttribute("role", "region");
  box.setAttribute("aria-label", "Install app");
  box.style.cssText = "position:fixed;right:16px;left:16px;max-width:420px;margin-left:auto;z-index:15;display:flex;gap:10px;align-items:center;" +
    "bottom:calc(16px + env(safe-area-inset-bottom,0px));padding:12px 14px;border-radius:14px;background:#101B3F;color:#fff;" +
    "box-shadow:0 8px 24px rgba(0,0,0,.25);font:14px/1.4 system-ui,sans-serif";
  const span = document.createElement("span");
  span.style.flex = "1";
  span.textContent = text;
  box.appendChild(span);
  if (actionLabel) {
    const go = document.createElement("button");
    go.textContent = actionLabel;
    go.style.cssText = "border:0;border-radius:9px;padding:.5em 1em;background:#4169E1;color:#fff;font:inherit;font-weight:600;cursor:pointer";
    go.onclick = onAction;
    box.appendChild(go);
  }
  const close = document.createElement("button");
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "✕";
  close.style.cssText = "border:0;background:transparent;color:#C7D2FE;font:inherit;font-size:16px;cursor:pointer;padding:.3em .5em";
  close.onclick = () => { try { localStorage.setItem(dismissedKey, "1"); } catch { /* ignore */ } box.remove(); };
  box.appendChild(close);
  document.body.appendChild(box);
}

const dismissed = () => { try { return localStorage.getItem(dismissedKey) === "1"; } catch { return false; } };

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  if (standalone() || dismissed()) return;
  banner("Install this app on your phone for quick access.", "Install", async () => {
    const prompt = deferredPrompt; deferredPrompt = null;
    document.getElementById("pwa-install")?.remove();
    if (prompt) { prompt.prompt(); await prompt.userChoice.catch(() => {}); }
  });
});

window.addEventListener("appinstalled", () => { deferredPrompt = null; document.getElementById("pwa-install")?.remove(); });

// iPhone/iPad Safari has no install prompt: show how to add it manually.
window.addEventListener("load", () => {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  const safari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
  if (ios && safari && !standalone() && !dismissed()) {
    banner("To install: tap Share, then “Add to Home Screen”.", null, null);
  }
});
