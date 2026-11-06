"use strict";
// 서버를 in-process 로 띄우고 /api/start 응답만 확인한다
const http = require("http");
require("../server.js");

const PORT = Number(process.env.PORT);

function get(path) {
  return new Promise((resolve) => {
    const r = http.request({ host: "127.0.0.1", port: PORT, path, method: "GET" }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; });
      res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    r.on("error", () => resolve({ status: 0 }));
    r.end();
  });
}

(async () => {
  // 서버가 실제로 응답할 때까지 기다린다 (고정 지연은 Drive 지연에서 깨진다)
  for (let i = 0; i < 100; i++) {
    const s = await get("/api/status");
    if (s.status === 200) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const body = JSON.stringify({ mode: "company", topic: "test", clientId: "apiprobeclient" });
  const req = http.request(
    { host: "127.0.0.1", port: PORT, path: "/api/start", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
    (res) => {
      let data = "";
      res.on("data", (d) => { data += d; });
      res.on("end", () => {
        const line = (res.statusCode >= 400 ? "START_FAILED " : "START_OK ") + data + "\n";
        process.stdout.write(line, () => process.exit(0));
      });
    },
  );
  req.on("error", (e) => { process.stdout.write("REQ_ERROR " + e.message + "\n", () => process.exit(0)); });
  req.end(body);
})();
