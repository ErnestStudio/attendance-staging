/* Browser bridge for the separate loopback copy of the original UI. */
window.OriginalBridge = (() => {
  const role = location.pathname.endsWith("/dashboard.html") ? "hr" : "employee";
  const storageKey = "original-preview.session." + role;
  const isWrite = new Set(["punch", "patchSubmit", "patchWithdraw", "patchDecide", "adminPatchDecide",
    "adminPatchVoid", "adminPunchAdd", "adminPunchEdit", "adminPunchVoid"]);
  const legacyReads = new Set(["config", "patchMine", "patchPending", "adminPatchList", "empList"]);
  const config = fetch("./local-config.json").then(async (response) => {
    const body = await response.json();
    if (!response.ok || body.apiUrl !== "https://gwvtoxzaovlvpcnjvjqv.supabase.co" || !body.anonKey) {
      throw new Error("找不到本機測試設定");
    }
    return body;
  });

  function decodeStorage() {
    try { return JSON.parse(sessionStorage.getItem(storageKey) || localStorage.getItem(storageKey) || "null"); }
    catch { return null; }
  }
  let session = decodeStorage();
  let refreshing;
  function save(value, remember = false) {
    session = value ? { ...value, remember } : null;
    localStorage.removeItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if (value) (remember ? localStorage : sessionStorage).setItem(storageKey, JSON.stringify(session));
  }

  function failure(message, code, status, params = {}) {
    return Object.assign(new Error(message), { code, status, params, net: status >= 500 });
  }

  async function request(path, input, timeout, jwt, asFile = false) {
    const { apiUrl, anonKey } = await config;
    const headers = { apikey: anonKey, "Content-Type": "application/json" };
    if (jwt) headers.Authorization = "Bearer " + jwt;
    let response;
    try {
      response = await fetch(apiUrl + path, { method: "POST", headers,
        body: JSON.stringify(input), signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      throw failure(error.name === "TimeoutError" ? "連線逾時，請稍後再試" : "連線失敗，請確認網路", "NET_FAIL", 503);
    }
    if (asFile && response.ok) return response;
    let payload;
    try { payload = await response.json(); }
    catch { throw failure("伺服器回應格式不正確", "SYS_BUSY", 503); }
    if (!response.ok || payload.ok === false) {
      const denied = path.startsWith("/rest/v1/") && payload.code === "42501";
      const code = denied && response.status === 403 ? "FORBIDDEN"
        : payload.code === "AUTH_REQUIRED" || (jwt && response.status === 401) ? "AUTH_EXPIRED" : payload.code;
      throw failure(code === "AUTH_EXPIRED" ? "登入已失效，請重新登入"
        : payload.msg ?? payload.message ?? "操作失敗",
      code || "REQUEST_FAILED", response.ok ? 400 : response.status, payload.params);
    }
    return payload;
  }

  function sessionFrom(token, refresh, seconds) {
    if (!token || !refresh || !Number.isFinite(seconds)) throw failure("登入回應不完整", "SYS_BUSY", 503);
    return { token, refresh, expiresAt: Date.now() + seconds * 1000 };
  }

  async function accessToken(timeout) {
    if (!session) throw failure("登入已失效，請重新登入", "AUTH_EXPIRED", 401);
    if (session.expiresAt - Date.now() < 30000) {
      const previous = session;
      refreshing ??= request("/auth/v1/token?grant_type=refresh_token",
        { refresh_token: previous.refresh }, timeout).then((data) => {
        if (session === previous) save(sessionFrom(data.access_token, data.refresh_token, data.expires_in), previous.remember);
      }).catch((err) => {
        if (err.status >= 400 && err.status < 500) throw failure("登入已失效，請重新登入", "AUTH_EXPIRED", 401);
        throw err;
      }).finally(() => { refreshing = undefined; });
      await refreshing;
    }
    if (!session) throw failure("登入已失效，請重新登入", "AUTH_EXPIRED", 401);
    return session.token;
  }

  const edge = (action, body, timeout, jwt, file) =>
    request("/functions/v1/attendance", { ...body, action }, timeout, jwt, file);
  const legacy = (action, body, timeout, jwt) =>
    request("/rest/v1/rpc/attendance_legacy_read", { p_action: action, p_input: body }, timeout, jwt);

  async function home(body, timeout, jwt) {
    const live = await edge("today", {}, timeout, jwt);
    if (!body.full) return live;
    const [cfg, patch, pending] = await Promise.all([
      legacy("config", {}, timeout, jwt),
      legacy("patchMine", {}, timeout, jwt),
      live.approval.isApprover ? legacy("patchPending", {}, timeout, jwt) : null,
    ]);
    return { ...live, cfg, patch, pending };
  }

  async function mutate(action, body, timeout, jwt) {
    const key = "original-preview.operation." + role + "." + action + (action === "punch" ? "." + body.type : "");
    const input = action === "punch" ? body.type : JSON.stringify(body);
    let pending;
    try { pending = JSON.parse(sessionStorage.getItem(key) || "null"); } catch {}
    const requestId = pending?.input === input ? pending.requestId : crypto.randomUUID();
    sessionStorage.setItem(key, JSON.stringify({ input, requestId }));
    try {
      const data = await edge(action, { ...body, requestId }, timeout, jwt);
      sessionStorage.removeItem(key);
      return data;
    } catch (error) {
      if (!error.net) sessionStorage.removeItem(key);
      throw error;
    }
  }

  async function employee(action, data = {}, timeout, remember) {
    if (action === "login") {
      const result = await request("/functions/v1/pin-login", { empId: data.empId, pin: data.pin }, timeout);
      const current = sessionFrom(result.token, result.refreshToken, result.expiresIn);
      const first = await home({ full: true }, timeout, current.token);
      save(current, remember);
      return { ...first, empId: result.empId, name: result.name, dept: result.dept, token: result.token };
    }
    const jwt = await accessToken(timeout);
    const { token: _token, empId: _employee, ...body } = data;
    if (action === "today") return home(body, timeout, jwt);
    if (legacyReads.has(action)) return legacy(action, body, timeout, jwt);
    if (isWrite.has(action)) return mutate(action, body, timeout, jwt);
    return edge(action, body, timeout, jwt);
  }

  async function hr(action, data = {}, timeout) {
    if (action === "adminLogin") {
      const result = await request("/functions/v1/original-hr", { action: "login", password: data.pw }, timeout);
      const current = sessionFrom(result.access_token, result.refresh_token, result.expires_in);
      const board = await edge("board", {}, timeout, current.token);
      save(current, true);
      return { ...board, token: current.token };
    }
    const jwt = await accessToken(timeout);
    const body = { ...data };
    if (action === "board" && !body.date) delete body.date;
    if (action === "adminAnnSave") {
      body.from = (body.from || "").replaceAll("/", "-");
      body.to = (body.to || "").replaceAll("/", "-");
    }
    if (["empList", "empSave", "empDelete", "adminDeptSave"].includes(action)) {
      return request("/functions/v1/original-hr", { action, input: body }, timeout, jwt);
    }
    if (action === "empUnlock") return request("/rest/v1/rpc/attendance_unlock_pin", { p_emp_id: body.empId }, timeout, jwt);
    if (legacyReads.has(action)) return legacy(action, body, timeout, jwt);
    if (isWrite.has(action)) {
      const value = await mutate(action, body, timeout, jwt);
      if (["adminPunchAdd", "adminPunchEdit", "adminPunchVoid"].includes(action)) {
        return edge("adminDay", { empId: body.empId, date: body.view || body.date }, timeout, jwt);
      }
      return value;
    }
    return edge(action, body, timeout, jwt);
  }

  async function download(report) {
    const jwt = await accessToken(30000);
    const response = await edge("export", { mode: report.mode, dept: report.dept, from: report.from, to: report.to,
      format: "csv" }, 90000, jwt, true);
    const href = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = href;
    link.download = (report.mode === "detail" ? "打卡明細_" : "每日彙總_") + report.from + "_" + report.to +
      (report.dept !== "全部" ? "_" + report.dept : "") + ".csv";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  }

  function clear() {
    const jwt = session?.token;
    save(null);
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith("original-preview.operation." + role + ".")) sessionStorage.removeItem(key);
    }
    if (jwt) void request("/auth/v1/logout?scope=local", {}, 10000, jwt, true).catch(() => {});
  }
  return { employee, hr, download, clear };
})();


