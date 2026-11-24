import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { fileURLToPath } from "node:url";

const html = new URL("./local.html", import.meta.url);
const clips = new Map(["local-test.mp4", "local-24fps.mp4", "local-60fps.mp4"].map(name =>
  ["/" + name, fileURLToPath(new URL("../.test/" + name, import.meta.url))]));
clips.set("/fg-bench.mp4", fileURLToPath(new URL("../.test/fg-ab-tools/fixture.mp4", import.meta.url)));
for (const height of [144, 240, 360, 480, 720, 1080, 1440]) {
  const name = "source-" + height + ".mp4";
  clips.set("/" + name, fileURLToPath(new URL("../.test/" + name, import.meta.url)));
}

export async function startFixture(port = 18765) {
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, "http://127.0.0.1").pathname;
      if (path === "/tools/local.html") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(await readFile(html));
        return;
      }
      const file = clips.get(path);
      if (!file) {
        response.writeHead(404).end();
        return;
      }
      const {size} = await stat(file);
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end) {
        response.writeHead(416, {"Content-Range":"bytes */" + size}).end();
        return;
      }
      response.setHeader("Accept-Ranges", "bytes");
      response.setHeader("Content-Type", "video/mp4");
      response.setHeader("Content-Length", end - start + 1);
      if (range) response.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + size);
      response.statusCode = range ? 206 : 200;
      if (request.method === "HEAD") { response.end(); return; }
      const stream = createReadStream(file, {start, end});
      response.on("close", () => stream.destroy());
      stream.on("error", () => response.destroy());
      stream.pipe(response);
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await startFixture();
  await startFixture(18766);
  console.log("Fixture: http://127.0.0.1:18765/tools/local.html");
}
