(function () {
  const C = window.DEMO_CONFIG, VIN = C.vin, ROUTE = window.ROUTE;
  const T = {
    telemetry: `vehicle/${VIN}/telemetry`,
    update: `$aws/things/${VIN}/shadow/update`,
    delta: `$aws/things/${VIN}/shadow/update/delta`,
    documents: `$aws/things/${VIN}/shadow/update/documents`,
    get: `$aws/things/${VIN}/shadow/get`,
    getAccepted: `$aws/things/${VIN}/shadow/get/accepted`,
    getRejected: `$aws/things/${VIN}/shadow/get/rejected`,
  };
  const $ = (id) => document.getElementById(id);
  const rand = () => Math.random().toString(36).slice(2, 8);
  document.querySelectorAll(".vin").forEach((e) => (e.textContent = VIN));
  $("car-id").textContent = VIN;

  // ---------- 消息流日志 ----------
  function log(cls, src, topic, payload) {
    const li = document.createElement("li");
    li.className = cls;
    const body = payload === undefined ? "" : typeof payload === "string" ? payload : JSON.stringify(payload);
    li.innerHTML = `<span class="t">${new Date().toLocaleTimeString()}</span><span class="src">${src}</span>` +
      (topic ? `<span class="topic"></span> ` : "") + `<span class="b"></span>`;
    if (topic) li.querySelector(".topic").textContent = topic;
    li.querySelector(".b").textContent = body.length > 160 ? body.slice(0, 160) + "…" : body;
    const ul = $("log");
    ul.prepend(li);
    while (ul.children.length > 80) ul.lastChild.remove();
  }

  // ---------- MQTT 连接（每次连接重新签名 URL） ----------
  async function mqttConnect(clientId, onConnect, onMessage, onClose) {
    const url = await AWSLite.iotWsUrl();
    const client = mqtt.connect(url, { clientId, protocolVersion: 4, clean: true, reconnectPeriod: 0, keepalive: 30, connectTimeout: 10000 });
    client.on("connect", () => onConnect(client));
    client.on("message", (topic, buf) => {
      let p; try { p = JSON.parse(buf.toString()); } catch { p = buf.toString(); }
      onMessage(topic, p);
    });
    client.on("error", (e) => log("err", "错误", "", String(e.message || e)));
    client.on("close", () => onClose && onClose());
    return client;
  }

  // ---------- 路线（按距离插值） ----------
  const toRad = (x) => (x * Math.PI) / 180;
  function dist(a, b) {
    const R = 6371000, dLat = toRad(b[0] - a[0]), dLng = toRad(b[1] - a[1]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  const cum = [0];
  for (let i = 1; i < ROUTE.length; i++) cum.push(cum[i - 1] + dist(ROUTE[i - 1], ROUTE[i]));
  const total = cum[cum.length - 1];
  function pointAt(m) {
    m = ((m % total) + total) % total;
    let i = 1;
    while (cum[i] < m) i++;
    const f = (m - cum[i - 1]) / (cum[i] - cum[i - 1] || 1), a = ROUTE[i - 1], b = ROUTE[i];
    return [+(a[0] + (b[0] - a[0]) * f).toFixed(6), +(a[1] + (b[1] - a[1]) * f).toFixed(6)];
  }

  // =====================================================================
  // ① 车辆模拟器（车端）
  // =====================================================================
  const car = { client: null, online: false, started: false, meters: 0, speed: 40, battery: 86, ac: "off", temp: 24, cabin: 31, sent: 0, wantOnline: false };
  const OUTSIDE = 31, SIM_SPEEDUP = 6;

  function renderCar() {
    $("c-speed").textContent = car.started ? Math.round(car.speed) : "-";
    $("c-battery").textContent = car.started ? car.battery.toFixed(1) : "-";
    $("c-ac").textContent = car.started ? (car.ac === "on" ? "开" : "关") : "-";
    $("c-temp").textContent = car.started ? car.temp : "-";
    $("c-cabin").textContent = car.started ? car.cabin.toFixed(1) : "-";
    $("c-sent").textContent = car.sent;
    $("car-dot").className = "dot " + (car.online ? "on" : car.started ? "off" : "");
    $("car-conn").textContent = !car.started ? "未启动" : car.online ? "已连接 IoT Core" : car.wantOnline ? "连接中…" : "离线（隧道中，无法上报）";
    $("car-net").textContent = !car.started || car.wantOnline ? "模拟断网（进隧道）" : "恢复网络（出隧道）";
    $("car-net").className = !car.started ? "" : car.wantOnline ? "warn" : "primary";
  }

  function reportState(reason) {
    const reported = { ac: car.ac, temp: car.temp };
    car.client.publish(T.update, JSON.stringify({ state: { reported } }), { qos: 1 });
    log("car", "车端", T.update, `${JSON.stringify({ state: { reported } })}  ← ${reason}`);
  }

  function applyCommand(delta, via) {
    const cmd = {};
    if (delta.ac !== undefined) cmd.ac = delta.ac;
    if (delta.temp !== undefined) cmd.temp = delta.temp;
    if (!Object.keys(cmd).length) return;
    log("car", "车端", "", `收到指令(${via}) ${JSON.stringify(cmd)}，执行中…`);
    setTimeout(() => {
      Object.assign(car, cmd);
      renderCar();
      if (car.online) reportState("指令执行完成");
    }, 1200);
  }

  async function carConnect() {
    car.wantOnline = true; renderCar();
    car.client = await mqttConnect(`iotlab-car-${rand()}`, (c) => {
      car.online = true; renderCar();
      log("car", "车端", "", "已连接，订阅 delta，并 shadow/get 拉取离线期间的指令");
      c.subscribe([T.delta, T.getAccepted, T.getRejected], { qos: 1 }, () => {
        c.publish(T.get, "{}", { qos: 1 });
        log("car", "车端", T.get, "{}");
      });
    }, (topic, p) => {
      if (topic === T.delta) applyCommand(p.state, "delta 推送");
      else if (topic === T.getAccepted) {
        const r = (p.state && p.state.reported) || {};
        if (r.ac !== undefined) car.ac = r.ac;
        if (r.temp !== undefined) car.temp = r.temp;
        renderCar();
        if (p.state && p.state.delta) applyCommand(p.state.delta, "上线后 get 拉取");
        else if (r.ac === undefined) reportState("首次上报状态");
      } else if (topic === T.getRejected) reportState("Shadow 不存在，首次上报");
    }, () => {
      car.online = false; renderCar();
      if (car.wantOnline) setTimeout(() => car.wantOnline && carConnect(), 2000);
    });
  }

  function carDisconnect() {
    car.wantOnline = false;
    if (car.client) car.client.end(true);
    car.online = false; renderCar();
    log("car", "车端", "", "网络断开（进入隧道）");
  }

  function carTick() {
    car.speed = Math.max(20, Math.min(70, car.speed + (Math.random() - 0.5) * 8));
    car.meters += (car.speed / 3.6) * SIM_SPEEDUP;
    localStorage.setItem("iotlab-car-meters", car.meters % total);
    car.battery = Math.max(5, car.battery - 0.02 - (car.ac === "on" ? 0.01 : 0));
    const target = car.ac === "on" ? car.temp : OUTSIDE;
    car.cabin += Math.sign(target - car.cabin) * Math.min(Math.abs(target - car.cabin), car.ac === "on" ? 0.6 : 0.2);
    renderCar();
    if (!car.online) return;
    const [lat, lng] = pointAt(car.meters);
    const msg = { lat, lng, speed: Math.round(car.speed), battery: +car.battery.toFixed(1), ac: car.ac, temp: car.temp, cabin: +car.cabin.toFixed(1) };
    car.client.publish(T.telemetry, JSON.stringify(msg), { qos: 1 });
    car.sent++;
    if (car.sent % 5 === 1) log("car", "车端", T.telemetry, msg);
  }

  $("car-start").onclick = () => {
    if (car.started) return;
    car.started = true;
    car.meters = +localStorage.getItem("iotlab-car-meters") || 0;
    $("car-start").disabled = true; $("car-net").disabled = false;
    carConnect().catch((e) => log("err", "错误", "", e.message));
    setInterval(carTick, 1000);
  };
  $("car-net").onclick = () => (car.wantOnline ? carDisconnect() : carConnect().catch((e) => log("err", "错误", "", e.message)));
  renderCar();

  // =====================================================================
  // ② 车主 App（云端视角）
  // =====================================================================
  const map = L.map("map", { zoomControl: true }).setView(ROUTE[0], 14);
  L.tileLayer("https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
    { subdomains: "1234", maxZoom: 18, attribution: "© 高德地图" }).addTo(map);
  L.polyline(ROUTE, { color: "#64748b", weight: 3, opacity: 0.5, dashArray: "4 6" }).addTo(map);
  const icon = (ac) => L.divIcon({ className: "", html: `<div class="car-icon ${ac === "on" ? "ac" : ""}"></div>`, iconSize: [24, 24], iconAnchor: [12, 12] });
  let marker = null, follow = true, lastSeen = 0, historyLine = null;
  const trail = L.polyline([], { color: "#22d3ee", weight: 4 }).addTo(map);
  map.on("dragstart", () => (follow = false));

  const app = { client: null, desired: {}, reported: {}, version: null, setTemp: 22 };

  function renderShadow() {
    const delta = {};
    for (const k of Object.keys(app.desired)) if (JSON.stringify(app.desired[k]) !== JSON.stringify(app.reported[k])) delta[k] = app.desired[k];
    $("s-desired").textContent = JSON.stringify(app.desired, null, 1);
    $("s-reported").textContent = JSON.stringify(app.reported, null, 1);
    const pending = Object.keys(delta).length > 0;
    $("s-delta").textContent = pending ? JSON.stringify(delta, null, 1) : "{}  ✓ 车辆状态与期望一致";
    $("s-delta").className = pending ? "pending" : "";
    $("shadow-ver").textContent = app.version ? `version ${app.version}` : "";
    $("cmd-status").textContent = pending
      ? (Date.now() - lastSeen > 3000 ? "⏳ 车辆离线：指令已存进 Shadow，车上线后会自动执行" : "⏳ 指令已下发，等待车辆执行…")
      : app.version ? "✓ 车辆已执行，reported 与 desired 一致" : "";
    $("ac-toggle").textContent = app.reported.ac === "on" ? "远程关空调" : "远程开空调";
    $("a-ac").textContent = app.reported.ac === undefined ? "-" : app.reported.ac === "on" ? `开 ${app.reported.temp}°C` : "关";
  }

  function onShadowState(state, version) {
    app.desired = (state && state.desired) || {};
    app.reported = (state && state.reported) || {};
    if (version) app.version = version;
    if (app.desired.temp) app.setTemp = app.desired.temp;
    $("temp-set").textContent = app.setTemp + "°C";
    renderShadow();
  }

  function sendDesired(desired) {
    if (!app.client || !app.client.connected) return;
    app.client.publish(T.update, JSON.stringify({ state: { desired } }), { qos: 1 });
    log("app", "App", T.update, { state: { desired } });
  }

  async function appConnect() {
    app.client = await mqttConnect(`iotlab-app-${rand()}`, (c) => {
      $("app-dot").className = "dot on"; $("app-conn").textContent = "已连接 IoT Core";
      c.subscribe([`vehicle/+/telemetry`, T.documents, T.getAccepted], { qos: 1 }, () => c.publish(T.get, "{}", { qos: 1 }));
    }, (topic, p) => {
      if (topic.endsWith("/telemetry")) {
        lastSeen = Date.now();
        const ll = [p.lat, p.lng];
        if (!marker) { marker = L.marker(ll, { icon: icon(p.ac) }).addTo(map); map.setView(ll, 15); }
        else { marker.setLatLng(ll); marker.setIcon(icon(p.ac)); }
        trail.addLatLng(ll);
        if (trail.getLatLngs().length > 120) trail.setLatLngs(trail.getLatLngs().slice(-120));
        if (follow) map.panTo(ll, { animate: true });
        $("a-speed").textContent = p.speed + " km/h";
        $("a-battery").textContent = p.battery + " %";
        $("a-cabin").textContent = p.cabin + " °C";
      } else if (topic === T.documents) {
        onShadowState(p.current.state, p.current.version);
        log("cloud", "Shadow", T.documents, { desired: p.current.state.desired, reported: p.current.state.reported });
      } else if (topic === T.getAccepted) {
        onShadowState(p.state, p.version);
      }
    }, () => {
      $("app-dot").className = "dot off"; $("app-conn").textContent = "断开，重连中…";
      setTimeout(() => appConnect().catch((e) => log("err", "错误", "", e.message)), 2000);
    });
  }

  setInterval(() => {
    const b = $("car-online");
    if (!lastSeen) { b.textContent = "车辆：等待上报"; b.className = "badge"; }
    else if (Date.now() - lastSeen < 3000) { b.textContent = "车辆：在线"; b.className = "badge on"; }
    else { b.textContent = `车辆：离线（${Math.round((Date.now() - lastSeen) / 1000)} 秒未上报）`; b.className = "badge off"; }
    renderShadow();
  }, 1000);

  $("ac-toggle").onclick = () => sendDesired(app.reported.ac === "on" ? { ac: "off" } : { ac: "on", temp: app.setTemp });
  const changeTemp = (d) => {
    app.setTemp = Math.max(16, Math.min(30, app.setTemp + d));
    $("temp-set").textContent = app.setTemp + "°C";
    sendDesired({ temp: app.setTemp });
  };
  $("temp-down").onclick = () => changeTemp(-1);
  $("temp-up").onclick = () => changeTemp(1);

  $("history").onclick = async () => {
    try {
      const r = await AWSLite.dynamodb("Query", {
        TableName: C.table, KeyConditionExpression: "vin = :v",
        ExpressionAttributeValues: { ":v": { S: VIN } }, ScanIndexForward: false, Limit: 600,
      });
      const pts = r.Items.reverse().map((i) => [+i.lat.N, +i.lng.N]);
      if (historyLine) historyLine.remove();
      historyLine = L.polyline(pts, { color: "#f59e0b", weight: 5, opacity: 0.8 }).addTo(map);
      if (pts.length) { follow = false; map.fitBounds(historyLine.getBounds(), { padding: [20, 20] }); }
      log("cloud", "DynamoDB", "", `Query vin=${VIN}：读取 ${r.Count} 条历史轨迹（Rule 写入，TTL 1 天自动过期）`);
    } catch (e) { log("err", "错误", "", e.message); }
  };

  appConnect().catch((e) => { $("app-conn").textContent = "连接失败"; log("err", "错误", "", e.message); });
})();
