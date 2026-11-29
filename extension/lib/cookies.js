// Cookie helpers: read Netscape cookies.txt or JSON exports (Cookie-Editor,
// EditThisCookie, Get cookies.txt), write Netscape format for yt-dlp, and
// install uploaded cookies into Chrome.

export function parseCookieFile(text) {
  const t = text.trim();
  if (t.startsWith("[") || t.startsWith("{")) return parseJson(t);
  return parseNetscape(t);
}

function parseJson(t) {
  let data = JSON.parse(t);
  if (!Array.isArray(data)) data = data.cookies || [];
  return data
    .filter((c) => c && c.name != null && c.domain)
    .map((c) => ({
      domain: c.domain,
      hostOnly: c.hostOnly ?? !c.domain.startsWith("."),
      path: c.path || "/",
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      expirationDate: c.expirationDate ?? c.expires ?? c.expiry ?? undefined,
      name: String(c.name),
      value: String(c.value ?? ""),
      sameSite: c.sameSite,
    }));
}

function parseNetscape(t) {
  const out = [];
  for (let line of t.split(/\r?\n/)) {
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice(10);
    } else if (!line.trim() || line.startsWith("#")) continue;
    const p = line.split("\t");
    if (p.length < 7) continue;
    const [domain, sub, path, secure, exp, name, ...rest] = p;
    out.push({
      domain,
      hostOnly: sub.toUpperCase() !== "TRUE",
      path: path || "/",
      secure: secure.toUpperCase() === "TRUE",
      httpOnly,
      expirationDate: Number(exp) || undefined,
      name,
      value: rest.join("\t"),
    });
  }
  return out;
}

export function toNetscape(cookies) {
  const lines = ["# Netscape HTTP Cookie File", "# Exported by Crate"];
  for (const c of cookies) {
    let domain = c.domain;
    const includeSub = !c.hostOnly;
    if (includeSub && !domain.startsWith(".")) domain = "." + domain;
    const prefix = c.httpOnly ? "#HttpOnly_" : "";
    lines.push([
      prefix + domain,
      includeSub ? "TRUE" : "FALSE",
      c.path || "/",
      c.secure ? "TRUE" : "FALSE",
      Math.floor(c.expirationDate || 0),
      c.name,
      c.value,
    ].join("\t"));
  }
  return lines.join("\n") + "\n";
}

export function filterDomain(cookies, ...domains) {
  return cookies.filter((c) => domains.some((d) => c.domain.replace(/^\./, "").endsWith(d)));
}

// Copy uploaded cookies into Chrome so the Spotify web player is signed in with them.
export async function installIntoChrome(cookies) {
  let ok = 0, failed = 0;
  for (const c of cookies) {
    const host = c.domain.replace(/^\./, "");
    const details = {
      url: `https://${host}${c.path || "/"}`,
      name: c.name,
      value: c.value,
      path: c.path || "/",
      secure: c.secure || c.name.startsWith("__Secure-") || c.name.startsWith("__Host-"),
      httpOnly: c.httpOnly,
    };
    if (!c.hostOnly && !c.name.startsWith("__Host-")) details.domain = c.domain;
    if (c.expirationDate) details.expirationDate = c.expirationDate;
    const ss = String(c.sameSite || "").toLowerCase();
    if (ss === "lax" || ss === "strict") details.sameSite = ss;
    else if (ss === "none" || ss === "no_restriction") { details.sameSite = "no_restriction"; details.secure = true; }
    try { (await chrome.cookies.set(details)) ? ok++ : failed++; } catch { failed++; }
  }
  return { ok, failed };
}

export async function chromeCookiesFor(...urls) {
  const map = new Map();
  for (const url of urls) {
    for (const c of await chrome.cookies.getAll({ url })) map.set(`${c.domain}|${c.path}|${c.name}`, c);
  }
  return [...map.values()];
}
