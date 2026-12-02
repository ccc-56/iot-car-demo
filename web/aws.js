// 浏览器里不引入 AWS SDK：Cognito 匿名身份换临时凭证 + 手写 SigV4 签名
(function () {
  const C = window.DEMO_CONFIG;
  const enc = new TextEncoder();
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  async function hmac(key, s) {
    const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key,
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return crypto.subtle.sign("HMAC", k, enc.encode(s));
  }
  async function signingKey(secret, date, service) {
    let k = await hmac("AWS4" + secret, date);
    k = await hmac(k, C.region);
    k = await hmac(k, service);
    return hmac(k, "aws4_request");
  }
  const amzDate = () => new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");

  async function cognito(target, body) {
    const r = await fetch(`https://cognito-identity.${C.region}.amazonaws.com/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AWSCognitoIdentityService." + target },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`${target}: ${j.message || j.__type}`);
    return j;
  }

  let creds = null;
  async function getCreds() {
    if (creds && creds.exp - Date.now() > 5 * 60e3) return creds;
    const key = "iotlab-identity-" + C.identityPoolId;
    let id = localStorage.getItem(key);
    let r;
    try {
      if (!id) throw new Error("no id");
      r = await cognito("GetCredentialsForIdentity", { IdentityId: id });
    } catch (e) {
      id = (await cognito("GetId", { IdentityPoolId: C.identityPoolId })).IdentityId;
      localStorage.setItem(key, id);
      r = await cognito("GetCredentialsForIdentity", { IdentityId: id });
    }
    const c = r.Credentials;
    creds = { ak: c.AccessKeyId, sk: c.SecretKey, st: c.SessionToken, exp: c.Expiration * 1000, identityId: id };
    return creds;
  }

  // IoT Core MQTT over WebSocket：预签名 URL（service = iotdevicegateway）
  async function iotWsUrl() {
    const c = await getCreds();
    const t = amzDate(), d = t.slice(0, 8), host = C.iotEndpoint;
    const scope = `${d}/${C.region}/iotdevicegateway/aws4_request`;
    const q = `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${encodeURIComponent(c.ak + "/" + scope)}` +
      `&X-Amz-Date=${t}&X-Amz-SignedHeaders=host`;
    const canonical = `GET\n/mqtt\n${q}\nhost:${host}\n\nhost\n${await sha256("")}`;
    const sts = `AWS4-HMAC-SHA256\n${t}\n${scope}\n${await sha256(canonical)}`;
    const sig = hex(await hmac(await signingKey(c.sk, d, "iotdevicegateway"), sts));
    return `wss://${host}/mqtt?${q}&X-Amz-Signature=${sig}&X-Amz-Security-Token=${encodeURIComponent(c.st)}`;
  }

  async function dynamodb(target, body) {
    const c = await getCreds();
    const host = `dynamodb.${C.region}.amazonaws.com`;
    const t = amzDate(), d = t.slice(0, 8), payload = JSON.stringify(body);
    const h = {
      "content-type": "application/x-amz-json-1.0", host, "x-amz-date": t,
      "x-amz-security-token": c.st, "x-amz-target": "DynamoDB_20120810." + target,
    };
    const names = Object.keys(h).sort(), signed = names.join(";");
    const canonical = `POST\n/\n\n${names.map((n) => `${n}:${h[n]}\n`).join("")}\n${signed}\n${await sha256(payload)}`;
    const scope = `${d}/${C.region}/dynamodb/aws4_request`;
    const sts = `AWS4-HMAC-SHA256\n${t}\n${scope}\n${await sha256(canonical)}`;
    const sig = hex(await hmac(await signingKey(c.sk, d, "dynamodb"), sts));
    const headers = { ...h, Authorization: `AWS4-HMAC-SHA256 Credential=${c.ak}/${scope}, SignedHeaders=${signed}, Signature=${sig}` };
    delete headers.host;
    const r = await fetch(`https://${host}/`, { method: "POST", headers, body: payload });
    const j = await r.json();
    if (!r.ok) throw new Error(`DynamoDB ${target}: ${j.message || j.Message || j.__type}`);
    return j;
  }

  window.AWSLite = { getCreds, iotWsUrl, dynamodb };
})();
