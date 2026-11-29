// Passes the token found by spotify-hook.js on to Crate's background worker.
window.addEventListener("message", (e) => {
  if (e.source !== window || e.data?.__crate !== "token") return;
  const { token, clientToken, host } = e.data;
  try { chrome.runtime.sendMessage({ type: "spotifyPageToken", token, clientToken, host }); } catch {}
});
