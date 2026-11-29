// Runs inside open.spotify.com (page context). Watches the headers the web player
// puts on its own API requests and hands the sign-in token to Crate. Read-only:
// it never changes or blocks any request.
(() => {
  const send = (headers, url) => {
    try {
      let auth, ct;
      const take = (k, v) => {
        const n = String(k).toLowerCase();
        if (n === "authorization") auth = String(v);
        else if (n === "client-token") ct = String(v);
      };
      if (!headers) return;
      if (headers instanceof Headers) headers.forEach((v, k) => take(k, v));
      else if (Array.isArray(headers)) headers.forEach(([k, v]) => take(k, v));
      else Object.entries(headers).forEach(([k, v]) => take(k, v));
      if (!auth || !/^bearer /i.test(auth)) return;
      let host = "";
      try { host = new URL(url, location.href).host; } catch {}
      window.postMessage({ __crate: "token", token: auth.slice(7).trim(), clientToken: ct, host }, location.origin);
    } catch {}
  };

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input?.url;
      send(init?.headers || (input instanceof Request ? input.headers : null), url);
    } catch {}
    return origFetch.apply(this, arguments);
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSet = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (m, url) { this.__crateUrl = url; return origOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try { send({ [k]: v }, this.__crateUrl); } catch {}
    return origSet.apply(this, arguments);
  };
})();
