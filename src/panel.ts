/**
 * The status page served at `/`. It holds no data and no secrets: everything it shows is
 * fetched from `/panel/status`, and it builds its elements from text, never from markup.
 */
export const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'">
<meta name="color-scheme" content="light dark">
<title>HFUT AI4S 网关状态</title>
<style>
  :root { --ok:#1a7f37; --bad:#cf222e; --warn:#9a6700; --line:#d0d7de; --muted:#57606a; --bg:#fff; --fg:#1f2328; }
  @media (prefers-color-scheme: dark) {
    :root { --ok:#3fb950; --bad:#f85149; --warn:#d29922; --line:#30363d; --muted:#8b949e; --bg:#0d1117; --fg:#e6edf3; }
  }
  body { margin:0; padding:16px; background:var(--bg); color:var(--fg); font:16px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; }
  main { max-width:720px; margin:0 auto; }
  h1 { font-size:1.25rem; margin:0 0 2px; }
  .sub { color:var(--muted); font-size:.9rem; margin-bottom:16px; }
  .card { border:1px solid var(--line); border-radius:8px; padding:12px 14px; margin-bottom:12px; }
  .card h2 { font-size:1rem; margin:0 0 6px; }
  .row { display:flex; justify-content:space-between; gap:16px; padding:2px 0; }
  .row span:first-child { color:var(--muted); flex:none; }
  .row span:last-child { text-align:right; overflow-wrap:anywhere; }
  .ok { color:var(--ok); } .bad { color:var(--bad); } .warn { color:var(--warn); }
  table { width:100%; border-collapse:collapse; font-size:.85rem; margin-top:6px; font-variant-numeric:tabular-nums; }
  th, td { text-align:left; padding:3px 8px 3px 0; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-weight:normal; }
  td.path { white-space:normal; overflow-wrap:anywhere; }
  form { display:flex; gap:8px; margin-top:10px; }
  input, button { padding:7px 10px; border:1px solid var(--line); border-radius:6px; background:inherit; color:inherit; font:inherit; }
  input { flex:1; min-width:0; }
  #error { white-space:pre-wrap; overflow-wrap:anywhere; }
  [hidden] { display:none; }
</style>
</head>
<body>
<main>
  <h1>HFUT AI4S 网关</h1>
  <div class="sub" id="subtitle">正在读取状态…</div>
  <div class="card bad" id="error" hidden></div>
  <div class="card" id="keycard" hidden>
    <div>这台设备需要网关 key（HFUT_AI_CLIENT_KEY）。key 只保存在这个标签页里。</div>
    <form id="keyform"><input id="keyinput" type="password" autocomplete="off" placeholder="网关 key"><button type="submit">连接</button></form>
  </div>
  <div class="card"><h2>WebVPN 登录</h2><div id="ticket"></div></div>
  <div class="card"><h2>运行</h2><div id="runtime"></div></div>
  <div class="card"><h2>请求</h2><div id="stats"></div><div id="recent"></div></div>
</main>
<script>
(function () {
  var KEY = sessionStorage.getItem('gateway-key') || '';
  var $ = function (id) { return document.getElementById(id); };

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function row(label, value, cls) {
    var el = document.createElement('div');
    el.className = 'row';
    var name = document.createElement('span');
    name.textContent = label;
    var text = document.createElement('span');
    text.textContent = value;
    if (cls) text.className = cls;
    el.appendChild(name);
    el.appendChild(text);
    return el;
  }
  function time(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return isNaN(d) ? '—' : d.toLocaleString('zh-CN', { hour12: false });
  }
  function clock(iso) {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
  }
  function duration(ms) {
    return ms < 1000 ? ms + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒';
  }

  function showError(message) {
    var box = $('error');
    box.textContent = '读取状态失败：' + message;
    box.hidden = false;
  }
  function askForKey() {
    $('keycard').hidden = false;
    $('keyinput').focus();
  }
  $('keyform').addEventListener('submit', function (event) {
    event.preventDefault();
    KEY = $('keyinput').value.trim();
    sessionStorage.setItem('gateway-key', KEY);
    $('keycard').hidden = true;
    tick();
  });

  function ticketRows(s) {
    var node = $('ticket');
    clear(node);
    var t = s.ticket;
    var state = !t.hasCookie ? ['未登录', 'bad'] : t.valid === true ? ['ticket 有效', 'ok'] : t.valid === false ? ['ticket 已过期', 'bad'] : ['ticket 已保存，暂时无法校验', 'warn'];
    node.appendChild(row('状态', state[0], state[1]));
    node.appendChild(row('保存于', time(t.updatedAt)));
    if (t.valid === false || !t.hasCookie) {
      node.appendChild(row('怎么办', '向网关发一个请求，或在运行网关的电脑上执行 hfut-ai4s login，会打开浏览器登录'));
    }
    if (s.login.pending) node.appendChild(row('登录窗口', '等待在浏览器里完成统一认证', 'warn'));
    if (s.login.cooldownMs > 0) node.appendChild(row('登录冷却', '剩余 ' + Math.ceil(s.login.cooldownMs / 1000) + ' 秒', 'warn'));
    if (s.login.lastError) node.appendChild(row('最近一次登录失败', s.login.lastError, 'bad'));
  }
  function runtimeRows(s) {
    var node = $('runtime');
    clear(node);
    node.appendChild(row('启动于', time(s.startedAt)));
    node.appendChild(row('队列', s.queue.active + ' / ' + s.queue.limit + ' 个请求进行中，' + s.queue.pending + ' 个排队'));
    node.appendChild(row('局域网访问', s.lan ? '已开启（设备需要网关 key）' : '关闭'));
    if (s.lastError) node.appendChild(row('最近错误', s.lastError, 'bad'));
  }
  function statsRows(s) {
    var node = $('stats');
    clear(node);
    var st = s.stats;
    var parts = ['成功 ' + st.ok, '客户端错误 ' + st.clientErrors, '失败 ' + st.failed];
    if (st.aborted > 0) parts.push('客户端取消 ' + st.aborted);
    node.appendChild(row('启动以来', st.total === 0 ? '还没有请求' : st.total + ' 个：' + parts.join('，')));
    if (st.rateLimited > 0) node.appendChild(row('上游限流（429）', st.rateLimited + ' 次，均已自动重试', 'warn'));

    var recent = $('recent');
    clear(recent);
    if (st.recent.length === 0) return;
    var table = document.createElement('table');
    var head = table.insertRow();
    ['时间', '方法', '路径', '状态', '耗时'].forEach(function (name) {
      var th = document.createElement('th');
      th.textContent = name;
      head.appendChild(th);
    });
    st.recent.slice(-10).reverse().forEach(function (entry) {
      var tr = table.insertRow();
      [clock(entry.at), entry.method, entry.path, String(entry.status), duration(entry.ms)].forEach(function (value, index) {
        var td = tr.insertCell();
        td.textContent = value;
        if (index === 2) td.className = 'path';
        if (index === 3) td.className = entry.status < 400 ? 'ok' : 'bad';
      });
    });
    recent.appendChild(table);
  }
  function render(s) {
    $('error').hidden = true;
    $('subtitle').textContent = s.name + ' ' + s.version + ' · 每 5 秒刷新';
    ticketRows(s);
    runtimeRows(s);
    statsRows(s);
  }
  function tick() {
    var headers = { Accept: 'application/json' };
    if (KEY) headers['x-gateway-key'] = KEY;
    return fetch('/panel/status?validate=1', { headers: headers, cache: 'no-store' })
      .then(function (response) {
        if (response.status === 401) {
          askForKey();
          throw new Error('网关 key 缺失或有误');
        }
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(render)
      .catch(function (error) {
        if (error.name === 'TypeError') showError('网关没有响应');
        else showError(error.message);
      });
  }
  tick();
  setInterval(tick, 5000);
})();
</script>
</body>
</html>
`;
