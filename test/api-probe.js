"use strict";
// 서버를 in-process 로 띄우고 /api/start 응답만 확인한다
const http = require("http");
require("../server.js");

setTimeout(() => {
  const body = JSON.stringify({ mode: "company", topic: "test" });
  const req = http.request(
    { host: "127.0.0.1", port: Number(process.env.PORT), path: "/api/start", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
    (res) => {
      let data = "";
      res.on("data", (d) => { data += d; });
      res.on("end", () => {
        // process.exit() 는 파이프로 나가는 stdout 을 잘라먹을 수 있다. flush 후 종료한다.
        const line = (res.statusCode >= 400 ? "START_FAILED " : "START_OK ") + data + "\n";
        process.stdout.write(line, () => process.exit(0));
      });
    },
  );
  req.on("error", (e) => { process.stdout.write("REQ_ERROR " + e.message + "\n", () => process.exit(0)); });
  req.end(body);
}, 1500);
