// Applies the saved theme before the page first paints (app.js only loads at the end of
// the page, which would flash the dark theme first). app.js keeps it up to date after that.
"use strict";
(function () {
  var theme = "dark";
  try { theme = JSON.parse(localStorage.getItem("settings") || "{}").theme || "dark"; } catch (e) {}
  if (theme === "system") theme = matchMedia("(prefers-contrast: more)").matches ? "contrast" : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta && theme === "light") meta.content = "#ffffff";
  if (meta && theme === "contrast") meta.content = "#000000";
  // On the app page (not the sign-in page), ask who's signed in right now: the answer is on its
  // way while the rest of the page and its scripts load. app.js picks it up (refreshStatus).
  if (document.documentElement.hasAttribute("data-app")) {
    try { window.earlyStatus = fetch("/api/status?sync=1"); window.earlyStatus.catch(function () {}); } catch (e) {}
  } else {
    // The sign-in page: what the address carried (#import from the old address, or a #channel) would be lost
    // on the way through Twitch, so put it aside for app.js.
    try {
      var hash = location.hash;
      if (hash.indexOf("#import=") === 0) {
        sessionStorage.setItem("arrivedImport", hash);
        history.replaceState(null, "", "/" + location.search);
      } else if (/^#[#@]?[a-z0-9_]{1,25}$/i.test(hash)) sessionStorage.setItem("arrivedChannel", hash);
    } catch (e) {}
  }
})();
