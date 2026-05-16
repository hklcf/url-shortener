// URL Shortener — Cloudflare Worker
// v1.3.0
// Author: HKLCF

const DEFAULT_EXPIRY_DAYS = 30;
const CODE_LENGTH = 6;
const CODE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW = 60;
const APP_VERSION = '1.3.0';

function generateCode() {
  const array = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(array);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_CHARS[array[i] % CODE_CHARS.length];
  }
  return code;
}

function generateSalt() {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  let binary = '';
  for (let i = 0; i < array.length; i++) {
    binary += String.fromCharCode(array[i]);
  }
  return btoa(binary);
}

async function hashPassword(password, salt) {
  const encoder = new TextEncoder();
  const data = encoder.encode(password + salt);
  const hash = await crypto.subtle.digest('SHA-256', data);
  const hashArray = new Uint8Array(hash);
  let binary = '';
  for (let i = 0; i < hashArray.length; i++) {
    binary += String.fromCharCode(hashArray[i]);
  }
  return btoa(binary);
}

function isValidUrl(string) {
  try {
    const url = new URL(string);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    }
  });
}

function htmlResponse(html, status) {
  return new Response(html, {
    status: status || 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

async function checkRateLimit(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = 'ratelimit:' + ip;
  const raw = await env.URL_SHORTENER_KV.get(key);
  const now = Math.floor(Date.now() / 1000);

  if (raw) {
    const data = JSON.parse(raw);
    if (data.windowStart + RATE_LIMIT_WINDOW > now) {
      if (data.count >= RATE_LIMIT_MAX) {
        return false;
      }
      data.count++;
      await env.URL_SHORTENER_KV.put(key, JSON.stringify(data));
      return true;
    }
  }

  await env.URL_SHORTENER_KV.put(key, JSON.stringify({ count: 1, windowStart: now }), { expirationTtl: RATE_LIMIT_WINDOW });
  return true;
}

async function handleShorten(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON body.' }, 400);
  }

  const url = (body.url || '').trim();
  const password = body.password || '';
  const expiresInDays = body.expiresInDays;

  if (!url || !isValidUrl(url)) {
    return jsonResponse({ success: false, error: 'A valid URL is required.' }, 400);
  }

  const days = expiresInDays !== undefined ? parseInt(expiresInDays, 10) : DEFAULT_EXPIRY_DAYS;
  if (isNaN(days) || days < 0 || days > 365) {
    return jsonResponse({ success: false, error: 'Expiration must be between 0 (permanent) and 365 days.' }, 400);
  }

  if (!(await checkRateLimit(request, env))) {
    return jsonResponse({ success: false, error: 'Rate limit exceeded. Try again later.' }, 429);
  }

  let code;
  let existing;
  let attempts = 0;
  do {
    code = generateCode();
    existing = await env.URL_SHORTENER_KV.get(code);
    attempts++;
    if (attempts > 10) {
      return jsonResponse({ success: false, error: 'Failed to generate unique code. Try again.' }, 500);
    }
  } while (existing);

  const hasPassword = password.length > 0;
  const salt = hasPassword ? generateSalt() : null;
  const passwordHash = hasPassword ? await hashPassword(password, salt) : null;
  const now = Math.floor(Date.now() / 1000);
  const isPermanent = days === 0;
  const expiresAt = isPermanent ? null : (now + (days * 86400));

  const data = {
    originalUrl: url,
    passwordHash: passwordHash,
    salt: salt,
    createdAt: now,
    expiresAt: expiresAt
  };

  const kvOpts = isPermanent ? {} : { expirationTtl: days * 86400 };
  await env.URL_SHORTENER_KV.put(code, JSON.stringify(data), kvOpts);

  const requestUrl = new URL(request.url);
  const baseUrl = requestUrl.protocol + '//' + requestUrl.host;

  return jsonResponse({
    success: true,
    code: code,
    shortUrl: baseUrl + '/' + code,
    expiresAt: expiresAt,
    hasPassword: hasPassword
  });
}

async function handleInfo(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const password = url.searchParams.get('password');

  if (!code) {
    return jsonResponse({ success: false, error: 'Code is required.' }, 400);
  }

  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return jsonResponse({ success: false, error: 'URL not found.' }, 404);
  }

  const data = JSON.parse(raw);

  if (data.passwordHash === null) {
    return jsonResponse({ success: false, error: 'No management password was set for this URL. It cannot be managed.' }, 400);
  }

  if (!password) {
    return jsonResponse({ success: false, error: 'Password is required.' }, 400);
  }

  const passwordHash = await hashPassword(password, data.salt);

  if (passwordHash !== data.passwordHash) {
    return jsonResponse({ success: false, error: 'Invalid password.' }, 403);
  }

  const now = Math.floor(Date.now() / 1000);
  if (data.expiresAt !== null && now > data.expiresAt) {
    return jsonResponse({ success: false, error: 'This URL has expired and can no longer be managed.' }, 410);
  }

  return jsonResponse({
    success: true,
    originalUrl: data.originalUrl,
    createdAt: data.createdAt,
    expiresAt: data.expiresAt
  });
}

async function handleUpdate(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON body.' }, 400);
  }

  const code = body.code || '';
  const password = body.password || '';
  const newUrl = body.newUrl;
  const newExpiresInDays = body.newExpiresInDays;

  if (!code) {
    return jsonResponse({ success: false, error: 'Code is required.' }, 400);
  }

  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return jsonResponse({ success: false, error: 'URL not found.' }, 404);
  }

  const data = JSON.parse(raw);

  if (data.passwordHash === null) {
    return jsonResponse({ success: false, error: 'No management password was set for this URL. It cannot be managed.' }, 400);
  }

  if (!password) {
    return jsonResponse({ success: false, error: 'Password is required.' }, 400);
  }

  const passwordHash = await hashPassword(password, data.salt);

  if (passwordHash !== data.passwordHash) {
    return jsonResponse({ success: false, error: 'Invalid password.' }, 403);
  }

  const now = Math.floor(Date.now() / 1000);
  if (data.expiresAt !== null && now > data.expiresAt) {
    return jsonResponse({ success: false, error: 'This URL has expired and can no longer be managed.' }, 410);
  }

  if (newUrl !== undefined && newUrl !== null && newUrl !== '') {
    if (!isValidUrl(newUrl)) {
      return jsonResponse({ success: false, error: 'Invalid URL.' }, 400);
    }
    data.originalUrl = newUrl.trim();
  }

  if (newExpiresInDays !== undefined && newExpiresInDays !== null && newExpiresInDays !== '') {
    const days = parseInt(newExpiresInDays, 10);
    if (isNaN(days) || days < 0 || days > 365) {
      return jsonResponse({ success: false, error: 'Expiration must be between 0 (permanent) and 365 days.' }, 400);
    }
    if (days === 0) {
      data.expiresAt = null;
    } else {
      data.expiresAt = now + (days * 86400);
    }
  }

  const isPermanent = data.expiresAt === null;
  const kvOpts = isPermanent ? {} : { expirationTtl: data.expiresAt - now };
  await env.URL_SHORTENER_KV.put(code, JSON.stringify(data), kvOpts);

  return jsonResponse({ success: true });
}

async function handleDelete(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON body.' }, 400);
  }

  const code = body.code || '';
  const password = body.password || '';

  if (!code) {
    return jsonResponse({ success: false, error: 'Code is required.' }, 400);
  }

  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return jsonResponse({ success: false, error: 'URL not found.' }, 404);
  }

  const data = JSON.parse(raw);

  if (data.passwordHash === null) {
    return jsonResponse({ success: false, error: 'No management password was set for this URL. It cannot be managed.' }, 400);
  }

  if (!password) {
    return jsonResponse({ success: false, error: 'Password is required.' }, 400);
  }

  const passwordHash = await hashPassword(password, data.salt);

  if (passwordHash !== data.passwordHash) {
    return jsonResponse({ success: false, error: 'Invalid password.' }, 403);
  }

  const now = Math.floor(Date.now() / 1000);
  if (data.expiresAt !== null && now > data.expiresAt) {
    return jsonResponse({ success: false, error: 'This URL has expired and can no longer be managed.' }, 410);
  }

  await env.URL_SHORTENER_KV.delete(code);

  return jsonResponse({ success: true });
}

async function handleRedirect(request, env) {
  const url = new URL(request.url);
  const code = url.pathname.slice(1);

  if (!code) {
    return serveFrontend();
  }

  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return htmlResponse(render404Page(), 404);
  }

  const data = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);

  if (data.expiresAt !== null && now > data.expiresAt) {
    return htmlResponse(renderExpiredPage(), 410);
  }

  return Response.redirect(data.originalUrl, 302);
}

function render404Page() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 - Not Found</title><style>body{font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#0f172a;color:#e2e8f0}div{text-align:center}h1{color:#ef4444;font-size:3rem;margin:0}p{color:#94a3b8;margin:16px 0}a{color:#3b82f6;text-decoration:none}a:hover{text-decoration:underline}</style></head><body><div><h1>404</h1><p>This short URL does not exist.</p><a href="/">Create a short URL</a></div></body></html>';
}

function renderExpiredPage() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link Expired</title><style>body{font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#0f172a;color:#e2e8f0}div{text-align:center}h1{color:#f59e0b;font-size:3rem;margin:0}p{color:#94a3b8;margin:16px 0}a{color:#3b82f6;text-decoration:none}a:hover{text-decoration:underline}</style></head><body><div><h1>Link Expired</h1><p>This short URL has expired.</p><a href="/">Create a new one</a></div></body></html>';
}

function serveFrontend() {
  return htmlResponse(getFrontendHtml());
}

function getFrontendHtml() {
  return '<!DOCTYPE html>' +
'<html lang="en">' +
'<head>' +
'<meta charset="utf-8">' +
'<meta name="viewport" content="width=device-width,initial-scale=1">' +
'<title>URL Shortener</title>' +
'<style>' +
'*,*::before,*::after{box-sizing:border-box}' +
'body{font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;margin:0;padding:24px;background:#0f172a;color:#e2e8f0;min-height:100vh}' +
'.container{width:100%;max-width:560px;margin:0 auto}' +
'.header{display:flex;align-items:center;justify-content:center;padding:16px 24px;background:linear-gradient(135deg,#1e293b,#0f172a);border:1px solid #334155;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.3);margin-bottom:12px}' +
'.header h1{margin:0;font-size:1.25rem;font-weight:600;color:#f1f5f9;display:flex;align-items:center;gap:8px}' +
'.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,.2)}' +
'.tabs{display:flex;gap:4px;margin-bottom:20px;background:#0f172a;border-radius:8px;padding:4px}' +
'.tab{flex:1;text-align:center;padding:10px;cursor:pointer;border-radius:6px;font-size:.875rem;font-weight:500;color:#64748b;transition:all .15s;border:none;background:none}' +
'.tab.active{background:#3b82f6;color:#fff}' +
'.tab:hover:not(.active){color:#e2e8f0}' +
'.field{margin-bottom:16px}' +
'.field label{display:block;font-size:.75rem;font-weight:500;color:#94a3b8;margin-bottom:4px;text-transform:uppercase;letter-spacing:.04em}' +
'.field .hint{font-size:.75rem;color:#f59e0b;margin-top:4px}' +
'input[type="text"],input[type="password"],input[type="number"]{width:100%;padding:10px 14px;border:1px solid #334155;border-radius:8px;font-size:.875rem;background:#0f172a;color:#e2e8f0;transition:border-color .2s,box-shadow .2s}' +
'input:focus{outline:none;border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.15)}' +
'input::placeholder{color:#475569}' +
'.btn{padding:12px 20px;border:none;border-radius:8px;font-size:.875rem;font-weight:600;cursor:pointer;transition:all .15s;display:inline-flex;align-items:center;justify-content:center;gap:6px}' +
'.btn-primary{background:#3b82f6;color:#fff}' +
'.btn-primary:hover{background:#2563eb}' +
'.btn-primary:disabled{opacity:.5;cursor:not-allowed}' +
'.btn-danger{background:#ef4444;color:#fff}' +
'.btn-danger:hover{background:#dc2626}' +
'.btn-full{width:100%}' +
'.result{margin-top:16px;padding:12px 16px;border-radius:8px;font-size:.875rem;line-height:1.5;display:none}' +
'.result.success{display:block;background:rgba(6,78,59,.5);border:1px solid rgba(5,150,105,.4);color:#6ee7b7}' +
'.result.error{display:block;background:rgba(69,10,10,.5);border:1px solid rgba(220,38,38,.4);color:#fca5a5}' +
'.result.info{display:block;background:rgba(30,58,95,.5);border:1px solid rgba(59,130,246,.3);color:#93c5fd}' +
'.short-url-box{display:flex;gap:8px;margin-top:8px}' +
'.short-url-box input{flex:1;padding:8px 12px;border:1px solid rgba(5,150,105,.4);border-radius:6px;font-size:.8125rem;background:#0f172a;color:#6ee7b7}' +
'.copy-btn{padding:8px 14px;background:rgba(5,150,105,.4);color:#6ee7b7;border:1px solid rgba(5,150,105,.4);border-radius:6px;cursor:pointer;font-size:.8125rem;font-weight:500;transition:all .15s}' +
'.copy-btn:hover{background:#059669;color:#fff}' +
'.info-grid{display:grid;gap:8px;font-size:.875rem}' +
'.info-grid .row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #334155}' +
'.info-grid .row:last-child{border-bottom:none}' +
'.info-grid .label{color:#94a3b8}' +
'.info-grid .value{color:#e2e8f0;text-align:right;word-break:break-all}' +
'.actions{display:flex;gap:8px;margin-top:16px}' +
'.actions .btn{flex:1}' +
'.hidden{display:none!important}' +
'.spinner{display:inline-block;width:14px;height:14px;border:2px solid rgba(255,255,255,.2);border-radius:50%;border-top-color:#fff;animation:spin .5s linear infinite;vertical-align:middle}' +
'@keyframes spin{to{transform:rotate(360deg)}}' +
'.footer{text-align:center;margin-top:24px;padding-top:16px;border-top:1px solid #1e293b;font-size:.75rem;color:#475569}' +
'</style>' +
'</head>' +
'<body>' +
'<div class="container">' +
'<div class="header"><h1><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>URL Shortener</h1></div>' +
'<div class="card">' +
'<div class="tabs">' +
'<button class="tab active" data-tab="create">Create</button>' +
'<button class="tab" data-tab="manage">Manage</button>' +
'</div>' +
'<div id="tab-create">' +
'<div class="field">' +
'<label for="url">Long URL</label>' +
'<input type="text" id="url" placeholder="https://example.com/very/long/url">' +
'</div>' +
'<div class="field">' +
'<label for="password">Management Password <span style="color:#64748b;font-weight:400;text-transform:none;letter-spacing:0">(optional)</span></label>' +
'<input type="password" id="password" placeholder="Without a password you cannot manage this URL">' +
'<div class="hint">Warning: without a password, you won\'t be able to edit or delete this URL later</div>' +
'</div>' +
'<div class="field">' +
'<label for="expiry">Expires in (days, 0 = Permanent)</label>' +
'<input type="number" id="expiry" value="30" min="0" max="365">' +
'</div>' +
'<button class="btn btn-primary btn-full" id="shorten-btn">Shorten URL</button>' +
'<div class="result" id="create-result"></div>' +
'</div>' +
'<div id="tab-manage" class="hidden">' +
'<div class="field">' +
'<label for="manage-code">Short Code</label>' +
'<input type="text" id="manage-code" placeholder="e.g. aB3xK9">' +
'</div>' +
'<div class="field">' +
'<label for="manage-password">Management Password</label>' +
'<input type="password" id="manage-password" placeholder="Enter the password you set">' +
'</div>' +
'<button class="btn btn-primary btn-full" id="fetch-btn">Fetch Info</button>' +
'<div class="result" id="manage-result"></div>' +
'<div id="manage-editor" class="hidden">' +
'<div class="info-grid" id="info-display"></div>' +
'<div class="field">' +
'<label for="new-url">New URL (leave blank to keep current)</label>' +
'<input type="text" id="new-url" placeholder="https://example.com/new-url">' +
'</div>' +
'<div class="field">' +
'<label for="new-expiry">New Expiration (days, 0 = Permanent)</label>' +
'<input type="number" id="new-expiry" value="30" min="0" max="365">' +
'</div>' +
'<div class="actions">' +
'<button class="btn btn-primary" id="update-btn">Update</button>' +
'<button class="btn btn-danger" id="delete-btn">Delete</button>' +
'</div>' +
'</div>' +
'</div>' +
'</div>' +
'<div class="footer">URL Shortener v' + APP_VERSION + ' &mdash; Author: HKLCF</div>' +
'</div>' +
'<script>' +
'var BASE = window.location.origin;' +
'function showResult(el, type, msg) { el.className = "result " + type; el.innerHTML = msg; }' +
'function shorten() {' +
'var btn = document.getElementById("shorten-btn");' +
'var url = document.getElementById("url").value.trim();' +
'var password = document.getElementById("password").value;' +
'var expiry = document.getElementById("expiry").value;' +
'var result = document.getElementById("create-result");' +
'if (!url) { showResult(result, "error", "Please enter a URL."); return; }' +
'btn.disabled = true; btn.innerHTML = "<span class=\\"spinner\\"></span>Shortening...";' +
'fetch(BASE + "/api/shorten", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: url, password: password, expiresInDays: parseInt(expiry) }) })' +
'.then(function(r) { return r.json(); })' +
'.then(function(data) {' +
'if (data.success) {' +
'var expiresText = data.expiresAt ? new Date(data.expiresAt * 1000).toLocaleString() : "Permanent";' +
'var pwdWarning = data.hasPassword ? "" : "<div style=\\"margin-top:8px;padding:8px;background:rgba(69,26,3,.5);border:1px solid rgba(217,119,6,.4);border-radius:6px;color:#fbbf24;font-size:.75rem\\">No password set \u2014 you cannot manage this URL later</div>";' +
'showResult(result, "success", "<div style=\\"margin-bottom:8px;font-weight:500\\">Short URL created!</div><div class=\\"short-url-box\\"><input type=\\"text\\" value=\\"" + data.shortUrl + "\\" readonly id=\\"short-url-input\\"><button class=\\"copy-btn\\" onclick=\\"copyShortUrl()\\">Copy</button></div><div style=\\"margin-top:8px;font-size:.75rem\\">Expires: " + expiresText + "</div>" + pwdWarning);' +
'} else { showResult(result, "error", data.error); }' +
'})' +
'.catch(function() { showResult(result, "error", "Network error. Please try again."); })' +
'.then(function() { btn.disabled = false; btn.textContent = "Shorten URL"; });' +
'}' +
'function copyShortUrl() {' +
'var input = document.getElementById("short-url-input");' +
'if (input) { input.select(); try { navigator.clipboard.writeText(input.value); } catch(e) {} }' +
'}' +
'function fetchInfo() {' +
'var btn = document.getElementById("fetch-btn");' +
'var code = document.getElementById("manage-code").value.trim();' +
'var password = document.getElementById("manage-password").value;' +
'var result = document.getElementById("manage-result");' +
'var editor = document.getElementById("manage-editor");' +
'if (!code) { showResult(result, "error", "Please enter a short code."); return; }' +
'if (!password) { showResult(result, "error", "Please enter the management password."); return; }' +
'btn.disabled = true; btn.textContent = "Fetching...";' +
'editor.classList.add("hidden");' +
'fetch(BASE + "/api/info?code=" + encodeURIComponent(code) + "&password=" + encodeURIComponent(password))' +
'.then(function(r) { return r.json(); })' +
'.then(function(data) {' +
'if (data.success) {' +
'showResult(result, "info", "URL found. You can manage it below.");' +
'var expiresText = data.expiresAt ? new Date(data.expiresAt * 1000).toLocaleString() : "Permanent";' +
'document.getElementById("info-display").innerHTML = ' +
'"<div class=\\"row\\"><span class=\\"label\\">Original URL</span><span class=\\"value\\">" + escapeHtml(data.originalUrl) + "</span></div>" + ' +
'"<div class=\\"row\\"><span class=\\"label\\">Created</span><span class=\\"value\\">" + new Date(data.createdAt * 1000).toLocaleString() + "</span></div>" + ' +
'"<div class=\\"row\\"><span class=\\"label\\">Expires</span><span class=\\"value\\">" + expiresText + "</span></div>";' +
'document.getElementById("new-url").value = data.originalUrl;' +
'editor.classList.remove("hidden");' +
'document.getElementById("manage-editor").dataset.code = code;' +
'} else { showResult(result, "error", data.error); }' +
'})' +
'.catch(function() { showResult(result, "error", "Network error. Please try again."); })' +
'.then(function() { btn.disabled = false; btn.textContent = "Fetch Info"; });' +
'}' +
'function updateUrl() {' +
'var code = document.getElementById("manage-editor").dataset.code;' +
'var password = document.getElementById("manage-password").value;' +
'var newUrl = document.getElementById("new-url").value.trim();' +
'var newExpiry = document.getElementById("new-expiry").value;' +
'var result = document.getElementById("manage-result");' +
'var body = { code: code, password: password };' +
'if (newUrl) body.newUrl = newUrl;' +
'if (newExpiry !== "") body.newExpiresInDays = parseInt(newExpiry);' +
'fetch(BASE + "/api/update", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })' +
'.then(function(r) { return r.json(); })' +
'.then(function(data) {' +
'if (data.success) { showResult(result, "success", "URL updated successfully!"); fetchInfo(); }' +
'else { showResult(result, "error", data.error); }' +
'})' +
'.catch(function() { showResult(result, "error", "Network error. Please try again."); });' +
'}' +
'function deleteUrl() {' +
'if (!confirm("Are you sure you want to delete this short URL?")) return;' +
'var code = document.getElementById("manage-editor").dataset.code;' +
'var password = document.getElementById("manage-password").value;' +
'var result = document.getElementById("manage-result");' +
'fetch(BASE + "/api/delete", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code, password: password }) })' +
'.then(function(r) { return r.json(); })' +
'.then(function(data) {' +
'if (data.success) { showResult(result, "success", "URL deleted successfully!"); document.getElementById("manage-editor").classList.add("hidden"); }' +
'else { showResult(result, "error", data.error); }' +
'})' +
'.catch(function() { showResult(result, "error", "Network error. Please try again."); });' +
'}' +
'function escapeHtml(str) {' +
'if (typeof str !== "string") return "";' +
'return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");' +
'}' +
'document.getElementById("shorten-btn").addEventListener("click", shorten);' +
'document.getElementById("fetch-btn").addEventListener("click", fetchInfo);' +
'document.getElementById("update-btn").addEventListener("click", updateUrl);' +
'document.getElementById("delete-btn").addEventListener("click", deleteUrl);' +
'document.querySelectorAll(".tab").forEach(function(tab) {' +
'tab.addEventListener("click", function() {' +
'document.querySelectorAll(".tab").forEach(function(t) { t.classList.remove("active"); });' +
'this.classList.add("active");' +
'document.getElementById("tab-create").classList.toggle("hidden", this.dataset.tab !== "create");' +
'document.getElementById("tab-manage").classList.toggle("hidden", this.dataset.tab !== "manage");' +
'});' +
'});' +
'</script>' +
'</body>' +
'</html>';
}

function checkAdmin(request, env) {
  const url = new URL(request.url);
  const pwd = url.searchParams.get('pwd') || '';
  return pwd && env.ADMIN_PASSWORD && pwd === env.ADMIN_PASSWORD;
}

async function handleAdminVerify(request, env) {
  let body;
  try { body = await request.json(); } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON body.' }, 400);
  }
  if (!env.ADMIN_PASSWORD || body.password !== env.ADMIN_PASSWORD) {
    return jsonResponse({ success: false, error: 'Invalid admin password.' }, 401);
  }
  return jsonResponse({ success: true });
}

async function handleAdminList(request, env) {
  if (!checkAdmin(request, env)) {
    return jsonResponse({ success: false, error: 'Unauthorized.' }, 401);
  }
  const url = new URL(request.url);
  const cursor = url.searchParams.get('cursor') || undefined;
  const search = (url.searchParams.get('search') || '').toLowerCase();

  const listResult = await env.URL_SHORTENER_KV.list({ cursor, limit: 100 });
  const urlKeys = listResult.keys.filter(function(k) { return !k.name.startsWith('ratelimit:'); });

  const values = await Promise.all(urlKeys.map(function(k) {
    return env.URL_SHORTENER_KV.get(k.name).then(function(v) {
      return { key: k.name, value: v ? JSON.parse(v) : null, expiration: k.expiration || null };
    });
  }));

  var filtered = values.filter(function(item) { return item.value !== null; });
  if (search) {
    filtered = filtered.filter(function(item) {
      return item.key.toLowerCase().includes(search) ||
        (item.value.originalUrl && item.value.originalUrl.toLowerCase().includes(search));
    });
  }

  const totalAll = await env.URL_SHORTENER_KV.list({ limit: 1000 });
  const total = totalAll.keys.filter(function(k) { return !k.name.startsWith('ratelimit:'); }).length;

  return jsonResponse({
    success: true,
    urls: filtered.map(function(item) {
      return {
        code: item.key,
        originalUrl: item.value.originalUrl,
        createdAt: item.value.createdAt,
        expiresAt: item.value.expiresAt,
        hasPassword: item.value.passwordHash !== null
      };
    }),
    cursor: listResult.list_complete ? null : listResult.cursor,
    total: total
  });
}

async function handleAdminGetUrl(request, env, code) {
  if (!checkAdmin(request, env)) {
    return jsonResponse({ success: false, error: 'Unauthorized.' }, 401);
  }
  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return jsonResponse({ success: false, error: 'URL not found.' }, 404);
  }
  const data = JSON.parse(raw);
  return jsonResponse({
    success: true,
    code: code,
    originalUrl: data.originalUrl,
    createdAt: data.createdAt,
    expiresAt: data.expiresAt,
    hasPassword: data.passwordHash !== null
  });
}

async function handleAdminUpdateUrl(request, env, code) {
  if (!checkAdmin(request, env)) {
    return jsonResponse({ success: false, error: 'Unauthorized.' }, 401);
  }
  let body;
  try { body = await request.json(); } catch {
    return jsonResponse({ success: false, error: 'Invalid JSON body.' }, 400);
  }

  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return jsonResponse({ success: false, error: 'URL not found.' }, 404);
  }
  const data = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);

  if (body.newUrl !== undefined && body.newUrl !== null && body.newUrl !== '') {
    if (!isValidUrl(body.newUrl)) {
      return jsonResponse({ success: false, error: 'Invalid URL.' }, 400);
    }
    data.originalUrl = body.newUrl.trim();
  }

  if (body.newExpiresInDays !== undefined && body.newExpiresInDays !== null && body.newExpiresInDays !== '') {
    const days = parseInt(body.newExpiresInDays, 10);
    if (isNaN(days) || days < 0 || days > 365) {
      return jsonResponse({ success: false, error: 'Expiration must be between 0 (permanent) and 365 days.' }, 400);
    }
    data.expiresAt = days === 0 ? null : (now + (days * 86400));
  }

  const isPermanent = data.expiresAt === null;
  const kvOpts = isPermanent ? {} : { expirationTtl: data.expiresAt - now };
  await env.URL_SHORTENER_KV.put(code, JSON.stringify(data), kvOpts);

  return jsonResponse({ success: true });
}

async function handleAdminDeleteUrl(request, env, code) {
  if (!checkAdmin(request, env)) {
    return jsonResponse({ success: false, error: 'Unauthorized.' }, 401);
  }
  const raw = await env.URL_SHORTENER_KV.get(code);
  if (!raw) {
    return jsonResponse({ success: false, error: 'URL not found.' }, 404);
  }
  await env.URL_SHORTENER_KV.delete(code);
  return jsonResponse({ success: true });
}

function getAdminHtml() {
  return '<!DOCTYPE html>' +
'<html lang="en">' +
'<head>' +
'<meta charset="utf-8">' +
'<meta name="viewport" content="width=device-width,initial-scale=1">' +
'<title>URL Shortener — Admin</title>' +
'<style>' +
'*,*::before,*::after{box-sizing:border-box}' +
'body{font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;margin:0;padding:24px;background:#0f172a;color:#e2e8f0;min-height:100vh}' +
'.container{width:100%;max-width:960px;margin:0 auto}' +
'.header{display:flex;align-items:center;justify-content:space-between;padding:16px 24px;background:linear-gradient(135deg,#1e293b,#0f172a);border:1px solid #334155;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.3)}' +
'.header h1{margin:0;font-size:1.25rem;font-weight:600;color:#f1f5f9;display:flex;align-items:center;gap:8px}' +
'.header h1 span{background:linear-gradient(135deg,#3b82f6,#2563eb);font-size:.6rem;padding:2px 8px;border-radius:4px;color:#fff;font-weight:500}' +
'.header a{color:#94a3b8;text-decoration:none;font-size:.8125rem;padding:6px 14px;border-radius:6px;border:1px solid #334155;transition:all .15s}' +
'.header a:hover{background:#334155;color:#e2e8f0;border-color:#475569}' +
'.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:24px;margin-top:12px;box-shadow:0 1px 3px rgba(0,0,0,.2)}' +
'.login-box{max-width:380px;margin:48px auto;padding:32px}' +
'.login-box h1{text-align:center;font-size:1.25rem;font-weight:600;margin:0 0 8px;color:#f1f5f9}' +
'.login-box p{text-align:center;font-size:.8125rem;color:#64748b;margin:0 0 24px}' +
'input[type="password"],input[type="text"],input[type="number"]{width:100%;padding:10px 14px;border:1px solid #334155;border-radius:8px;font-size:.875rem;background:#0f172a;color:#e2e8f0;transition:border-color .2s,box-shadow .2s;margin-bottom:12px}' +
'input:focus{outline:none;border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.15)}' +
'input::placeholder{color:#475569}' +
'.btn{padding:10px 20px;border:none;border-radius:8px;font-size:.875rem;font-weight:600;cursor:pointer;transition:all .15s;display:inline-flex;align-items:center;justify-content:center;gap:6px}' +
'.btn-primary{background:#3b82f6;color:#fff}' +
'.btn-primary:hover{background:#2563eb}' +
'.btn-secondary{background:#334155;color:#e2e8f0}' +
'.btn-secondary:hover{background:#475569}' +
'.btn-danger{background:#ef4444;color:#fff}' +
'.btn-danger:hover{background:#dc2626}' +
'.btn-sm{padding:6px 12px;font-size:.75rem}' +
'.btn-full{width:100%}' +
'.search-box{display:flex;gap:8px}' +
'.search-box input{flex:1;margin:0}' +
'.stat-row{display:flex;gap:12px;margin-bottom:16px}' +
'.stat-card{flex:1;background:#0f172a;border:1px solid #334155;border-radius:8px;padding:12px 16px;text-align:center}' +
'.stat-card .num{font-size:1.5rem;font-weight:700;color:#f1f5f9}' +
'.stat-card .lbl{font-size:.75rem;color:#64748b;margin-top:2px}' +
'.table-wrap{overflow-x:auto;border:1px solid #334155;border-radius:8px}' +
'.table{width:100%;border-collapse:collapse;font-size:.8125rem}' +
'.table th{padding:10px 12px;text-align:left;color:#94a3b8;font-weight:500;font-size:.75rem;text-transform:uppercase;letter-spacing:.04em;background:#0f172a;border-bottom:1px solid #334155}' +
'.table td{padding:10px 12px;border-bottom:1px solid #1e293b;color:#e2e8f0;vertical-align:middle}' +
'.table tr:last-child td{border-bottom:none}' +
'.table tr:hover td{background:rgba(51,65,85,.4)}' +
'.table .code-cell{font-family:ui-monospace,monospace;font-weight:500;color:#93c5fd}' +
'.badge{display:inline-block;padding:2px 8px;border-radius:9999px;font-size:.6875rem;font-weight:500}' +
'.badge-green{background:rgba(6,78,59,.5);color:#6ee7b7;border:1px solid rgba(5,150,105,.4)}' +
'.badge-red{background:rgba(69,10,10,.5);color:#fca5a5;border:1px solid rgba(220,38,38,.4)}' +
'.badge-yellow{background:rgba(69,26,3,.5);color:#fbbf24;border:1px solid rgba(217,119,6,.4)}' +
'.badge-blue{background:rgba(30,58,95,.5);color:#93c5fd;border:1px solid rgba(59,130,246,.3)}' +
'.toolbar{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:8px}' +
'.toolbar-left{flex:1;min-width:200px}' +
'.toolbar-right{display:flex;gap:8px;align-items:center}' +
'.footer{text-align:center;margin-top:24px;padding-top:16px;border-top:1px solid #1e293b;font-size:.75rem;color:#475569}' +
'.pagination{display:flex;justify-content:center;align-items:center;gap:8px;margin-top:16px}' +
'.pagination button{padding:6px 14px;font-size:.8125rem}' +
'.pagination button:disabled{opacity:.4;cursor:default}' +
'.pagination .info{font-size:.8125rem;color:#94a3b8}' +
'.error{color:#fca5a5;font-size:.8125rem;margin-top:8px}' +
'.hidden{display:none!important}' +
'.spinner{display:inline-block;width:14px;height:14px;border:2px solid rgba(255,255,255,.2);border-radius:50%;border-top-color:#fff;animation:spin .5s linear infinite;vertical-align:middle}' +
'@keyframes spin{to{transform:rotate(360deg)}}' +
'.truncate{max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;vertical-align:middle}' +
'.copy-link{color:#93c5fd;cursor:pointer;text-decoration:none;transition:color .15s}' +
'.copy-link:hover{color:#3b82f6;text-decoration:underline}' +
'.empty-state{text-align:center;padding:40px 20px;color:#64748b}' +
'.empty-state .icon{font-size:2.5rem;margin-bottom:8px}' +
'.empty-state p{margin:0;font-size:.875rem}' +
'.modal{position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.6);backdrop-filter:blur(4px);display:flex;justify-content:center;align-items:center;z-index:100;padding:20px}' +
'.modal-content{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:28px;width:100%;max-width:480px;max-height:80vh;overflow-y:auto;box-shadow:0 20px 60px rgba(0,0,0,.4)}' +
'.modal-content h2{margin:0 0 20px;font-size:1.125rem;color:#f1f5f9;display:flex;align-items:center;gap:8px}' +
'.modal-content h2 .code{font-family:ui-monospace,monospace;color:#93c5fd}' +
'.field{margin-bottom:16px}' +
'.field label{display:block;font-size:.75rem;font-weight:500;color:#94a3b8;margin-bottom:4px;text-transform:uppercase;letter-spacing:.04em}' +
'.field input{margin-bottom:0}' +
'.field .value{font-size:.875rem;color:#e2e8f0;word-break:break-all}' +
'.modal-actions{display:flex;gap:8px;margin-top:24px;padding-top:16px;border-top:1px solid #334155}' +
'.modal-actions .btn{flex:1}' +
'</style>' +
'</head>' +
'<body>' +
'<div class="container" id="app">' +
'<div class="header">' +
'<h1><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>URL Shortener<span>Admin</span></h1>' +
'<a href="/">Back to App</a>' +
'</div>' +
'<div id="login-section" class="card login-box">' +
'<h1>Admin Login</h1>' +
'<p>Enter the admin password to manage all shortened URLs.</p>' +
'<input type="password" id="admin-pwd" placeholder="Enter admin password" onkeydown="if(event.key===\'Enter\')login()" autofocus>' +
'<button class="btn btn-primary btn-full" onclick="login()" id="login-btn">Login</button>' +
'<div class="error" id="login-error"></div>' +
'</div>' +
'<div id="admin-section" class="hidden">' +
'<div class="card">' +
'<div class="toolbar">' +
'<div class="toolbar-left">' +
'<div class="search-box">' +
'<input type="text" id="search-input" placeholder="Search by short code or URL..." onkeydown="if(event.key===\'Enter\')search()">' +
'<button class="btn btn-primary" onclick="search()">Search</button>' +
'</div>' +
'</div>' +
'<div class="toolbar-right" id="all-info" style="display:none">' +
'<span id="all-count" style="font-size:.8125rem;color:#94a3b8"></span>' +
'</div>' +
'</div>' +
'<div id="loading" class="hidden" style="text-align:center;padding:20px"><span class="spinner"></span> Loading...</div>' +
'<div id="urls-container"></div>' +
'<div class="pagination" id="pagination" style="display:none">' +
'<button class="btn btn-sm btn-secondary" id="prev-btn" onclick="prevPage()" disabled>&larr; Prev</button>' +
'<span class="info" id="page-info"></span>' +
'<button class="btn btn-sm btn-secondary" id="next-btn" onclick="nextPage()">Next &rarr;</button>' +
'</div>' +
'</div>' +
'<div class="footer">URL Shortener v' + APP_VERSION + ' &mdash; Author: HKLCF</div>' +
'</div>' +
'<div id="edit-modal" class="modal hidden">' +
'<div class="modal-content">' +
'<h2>Edit <span class="code" id="modal-code"></span></h2>' +
'<div class="field">' +
'<label>Original URL</label>' +
'<input type="text" id="edit-url" placeholder="https://example.com">' +
'</div>' +
'<div class="field">' +
'<label>Expiration (days, 0 = Permanent)</label>' +
'<input type="number" id="edit-expiry" min="0" max="365" placeholder="30">' +
'</div>' +
'<div class="modal-actions">' +
'<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
'<button class="btn btn-danger" onclick="confirmDelete()">Delete</button>' +
'<button class="btn btn-primary" onclick="saveEdit()">Save</button>' +
'</div>' +
'<div class="error" id="edit-error"></div>' +
'</div>' +
'</div>' +
'<script>' +
'var ADMIN_PWD = "";' +
'var CURRENT_CURSOR = null;' +
'var CURSOR_STACK = [];' +
'var CURRENT_SEARCH = "";' +
'function login() {' +
'var pwd = document.getElementById("admin-pwd").value;' +
'var btn = document.getElementById("login-btn");' +
'if (!pwd) { document.getElementById("login-error").textContent = "Enter admin password"; return; }' +
'btn.disabled = true; btn.innerHTML = "<span class=\\"spinner\\"></span>Verifying...";' +
'fetch("/api/admin/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: pwd }) })' +
'.then(function(r) { return r.json(); })' +
'.then(function(d) {' +
'if (d.success) { ADMIN_PWD = pwd; document.getElementById("login-section").classList.add("hidden"); document.getElementById("admin-section").classList.remove("hidden"); loadUrls(); }' +
'else { document.getElementById("login-error").textContent = d.error; btn.disabled = false; btn.textContent = "Login"; }' +
'})' +
'.catch(function() { document.getElementById("login-error").textContent = "Network error"; btn.disabled = false; btn.textContent = "Login"; });' +
'}' +
'function loadUrls(cursor) {' +
'var container = document.getElementById("urls-container");' +
'var loading = document.getElementById("loading");' +
'loading.classList.remove("hidden");' +
'var params = "?pwd=" + encodeURIComponent(ADMIN_PWD);' +
'if (cursor) params += "&cursor=" + encodeURIComponent(cursor);' +
'if (CURRENT_SEARCH) params += "&search=" + encodeURIComponent(CURRENT_SEARCH);' +
'fetch("/api/admin/urls" + params).then(function(r) { return r.json(); }).then(function(d) {' +
'loading.classList.add("hidden");' +
'if (d.success) { renderUrls(d.urls, d.cursor, d.total); }' +
'else { container.innerHTML = "<div class=\\"error\\">" + (d.error || "Failed to load URLs") + "</div>"; }' +
'}).catch(function() { loading.classList.add("hidden"); container.innerHTML = "<div class=\\"error\\">Network error</div>"; });' +
'}' +
'function renderUrls(urls, nextCursor, total) {' +
'var container = document.getElementById("urls-container");' +
'var pagination = document.getElementById("pagination");' +
'if (!urls || urls.length === 0) { container.innerHTML = "<div class=\\"empty-state\\"><div class=\\"icon\\">&#128269;</div><p>No URLs found</p></div>"; pagination.style.display = "none"; return; }' +
'var html = "<div class=\\"table-wrap\\"><table class=\\"table\\"><thead><tr><th>Code</th><th>URL</th><th>Expires</th><th>Password</th><th>Actions</th></tr></thead><tbody>";' +
'for (var i = 0; i < urls.length; i++) {' +
'var u = urls[i];' +
'var expiresText = u.expiresAt ? new Date(u.expiresAt * 1000).toLocaleString() : "<span class=\\"badge badge-blue\\">Permanent</span>";' +
'var pwdBadge = u.hasPassword ? "<span class=\\"badge badge-green\\">Set</span>" : "<span class=\\"badge badge-red\\">None</span>";' +
'var isExpired = u.expiresAt && (Math.floor(Date.now() / 1000) > u.expiresAt);' +
'html += "<tr>" +' +
'"<td><a class=\\"code-cell copy-link\\" href=\\"#\\" data-code=\\"" + u.code + "\\" onclick=\\"return editCode(this)\\">" + u.code + "</a></td>" +' +
'"<td><span class=\\"truncate\\" title=\\"" + escapeHtml(u.originalUrl) + "\\">" + escapeHtml(u.originalUrl) + "</span></td>" +' +
'"<td>" + (isExpired ? "<span class=\\"badge badge-red\\">Expired</span>" : expiresText) + "</td>" +' +
'"<td>" + pwdBadge + "</td>" +' +
'"<td><button class=\\"btn btn-sm btn-primary\\" data-code=\\"" + u.code + "\\" onclick=\\"return editCode(this)\\">Edit</button></td>" +' +
'"</tr>";' +
'}' +
'html += "</tbody></table></div>";' +
'container.innerHTML = html;' +
'document.getElementById("all-info").style.display = ""; document.getElementById("all-count").textContent = total + " total URL(s)";' +
'if (nextCursor) { CURSOR_STACK.push(nextCursor); document.getElementById("next-btn").disabled = false; }' +
'else { document.getElementById("next-btn").disabled = true; }' +
'document.getElementById("prev-btn").disabled = CURSOR_STACK.length <= 1;' +
'document.getElementById("page-info").innerHTML = "Page " + CURSOR_STACK.length + " &middot; " + urls.length + " on this page";' +
'pagination.style.display = "flex";' +
'}' +
'function nextPage() {' +
'var cursors = CURSOR_STACK;' +
'if (cursors.length > 0) { loadUrls(cursors[cursors.length - 1]); }' +
'}' +
'function prevPage() {' +
'if (CURSOR_STACK.length > 1) { CURSOR_STACK.pop(); loadUrls(CURSOR_STACK.length > 1 ? CURSOR_STACK[CURSOR_STACK.length - 2] : null); }' +
'}' +
'function search() {' +
'CURRENT_SEARCH = document.getElementById("search-input").value.trim();' +
'CURSOR_STACK = [];' +
'loadUrls();' +
'}' +
'function openEdit(code) {' +
'document.getElementById("modal-code").textContent = code;' +
'document.getElementById("edit-url").value = "";' +
'document.getElementById("edit-expiry").value = "";' +
'document.getElementById("edit-error").textContent = "";' +
'document.getElementById("edit-modal").dataset.code = code;' +
'document.getElementById("edit-modal").classList.remove("hidden");' +
'document.getElementById("edit-url").disabled = true;' +
'document.getElementById("edit-expiry").disabled = true;' +
'fetch("/api/admin/url/" + code + "?pwd=" + encodeURIComponent(ADMIN_PWD)).then(function(r) { return r.json(); }).then(function(d) {' +
'if (d.success) {' +
'document.getElementById("edit-url").value = d.originalUrl;' +
'document.getElementById("edit-expiry").value = d.expiresAt ? Math.round((d.expiresAt - Math.floor(Date.now() / 1000)) / 86400) : 0;' +
'document.getElementById("edit-url").disabled = false;' +
'document.getElementById("edit-expiry").disabled = false;' +
'} else { document.getElementById("edit-error").textContent = d.error; }' +
'}).catch(function() { document.getElementById("edit-error").textContent = "Network error"; });' +
'}' +
'function closeModal() { document.getElementById("edit-modal").classList.add("hidden"); }' +
'function saveEdit() {' +
'var code = document.getElementById("edit-modal").dataset.code;' +
'var newUrl = document.getElementById("edit-url").value.trim();' +
'var newExpiry = document.getElementById("edit-expiry").value;' +
'var body = {};' +
'if (newUrl) body.newUrl = newUrl;' +
'if (newExpiry !== "") body.newExpiresInDays = parseInt(newExpiry);' +
'document.getElementById("edit-error").textContent = "";' +
'fetch("/api/admin/url/" + code + "?pwd=" + encodeURIComponent(ADMIN_PWD), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })' +
'.then(function(r) { return r.json(); }).then(function(d) {' +
'if (d.success) { closeModal(); loadUrls(); }' +
'else { document.getElementById("edit-error").textContent = d.error; }' +
'}).catch(function() { document.getElementById("edit-error").textContent = "Network error"; });' +
'}' +
'function confirmDelete() {' +
'if (!confirm("Delete this short URL? This cannot be undone.")) return;' +
'var code = document.getElementById("edit-modal").dataset.code;' +
'document.getElementById("edit-error").textContent = "";' +
'fetch("/api/admin/url/" + code + "?pwd=" + encodeURIComponent(ADMIN_PWD), { method: "DELETE" })' +
'.then(function(r) { return r.json(); }).then(function(d) {' +
'if (d.success) { closeModal(); loadUrls(); }' +
'else { document.getElementById("edit-error").textContent = d.error; }' +
'}).catch(function() { document.getElementById("edit-error").textContent = "Network error"; });' +
'}' +
'function editCode(el) { openEdit(el.getAttribute("data-code")); return false; }' +
'function escapeHtml(str) { if (typeof str !== "string") return ""; return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }' +
'document.addEventListener("click", function(e) { if (e.target.classList.contains("modal")) closeModal(); });' +
'</script>' +
'</body>' +
'</html>';
}

function serveAdmin() {
  return htmlResponse(getAdminHtml());
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        }
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/admin') {
        return serveAdmin();
      }
      if (path === '/api/admin/verify' && request.method === 'POST') {
        return handleAdminVerify(request, env);
      }
      if (path === '/api/admin/urls' && request.method === 'GET') {
        return handleAdminList(request, env);
      }
      if (path.startsWith('/api/admin/url/')) {
        const code = path.slice('/api/admin/url/'.length);
        if (request.method === 'GET') return handleAdminGetUrl(request, env, code);
        if (request.method === 'PUT') return handleAdminUpdateUrl(request, env, code);
        if (request.method === 'DELETE') return handleAdminDeleteUrl(request, env, code);
      }
      if (path === '/api/shorten' && request.method === 'POST') {
        return handleShorten(request, env);
      }
      if (path === '/api/info' && request.method === 'GET') {
        return handleInfo(request, env);
      }
      if (path === '/api/update' && request.method === 'PUT') {
        return handleUpdate(request, env);
      }
      if (path === '/api/delete' && request.method === 'DELETE') {
        return handleDelete(request, env);
      }
      if (path === '/') {
        return serveFrontend();
      }
      return handleRedirect(request, env);
    } catch (err) {
      return jsonResponse({ success: false, error: 'Internal server error' }, 500);
    }
  }
};
