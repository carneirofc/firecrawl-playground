import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const engine = process.env.CONTAINER_ENGINE || "docker";
const caddyImage = readFileSync(`${root}Dockerfile`, "utf8").match(/^FROM (\S+)/m)[1];
const container = `playground-proxy-test-${process.pid}`;
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

let api;
let port;
let apiCalls = 0;

const request = (path, headers = {}, method = "POST") => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path, method, headers }, res => {
    res.resume();
    res.on("end", () => resolve(res.statusCode));
  });
  req.on("error", reject);
  req.end();
});

before(async () => {
  api = http.createServer((_req, res) => { apiCalls++; res.setHeader("access-control-allow-origin", "*"); res.end("{}"); });
  const apiPort = await listen(api);
  const placeholder = http.createServer();
  port = await listen(placeholder);
  await new Promise(resolve => placeholder.close(resolve));
  execFileSync(engine, ["run", "--rm", "-d", "--name", container, "--network", "host",
    "-e", `FIRECRAWL_UPSTREAM=127.0.0.1:${apiPort}`, "-e", `LISTEN_PORT=${port}`,
    "-v", `${root}Caddyfile:/etc/caddy/Caddyfile:ro`, "-v", `${root}www:/srv:ro`, caddyImage]);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await request("/healthz", {}, "GET").catch(() => 0) === 200) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Caddy did not start");
});

after(() => {
  execFileSync(engine, ["rm", "-f", container]);
  api.close();
});

test("the playground's own page and non-browser clients reach the API", async () => {
  const own = `127.0.0.1:${port}`;
  for (const headers of [
    {},
    { origin: `http://${own}` },
    { origin: `https://${own}` },
    { origin: `http://${own}`, "sec-fetch-site": "same-origin" },
    { origin: "https://behind-a-proxy.test", "sec-fetch-site": "same-origin" },
    { "sec-fetch-site": "none" },
  ]) {
    assert.equal(await request("/v2/scrape", headers), 200, JSON.stringify(headers));
  }
});

test("pages of other sites cannot drive the API", async () => {
  const callsBefore = apiCalls;
  for (const path of ["/v1/scrape", "/v2/scrape", "/V2/scrape", "//v2/scrape", "/x/../v2/scrape"]) {
    for (const headers of [
      { origin: "https://evil.test" },
      { origin: "null" },
      { origin: "https://evil.test", "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "cross-site" },
      { origin: "https://sibling.test", "sec-fetch-site": "same-site" },
    ]) {
      await request(path, headers);
      await request(path, headers, "OPTIONS");
      assert.equal(apiCalls, callsBefore, `${path} ${JSON.stringify(headers)}`);
    }
  }
  assert.equal(await request("/v2/scrape", { origin: "https://evil.test" }), 403);
});
