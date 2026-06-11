#!/usr/bin/env node
/**
 * Bundle index.html + data/*.js into a single Cloudflare Worker script that
 * serves the static site. Output: build/worker.js
 *
 * We embed each file's bytes as a base64 string and decode at request time —
 * this avoids any quoting/escaping issues with JS template literals across
 * 3MB of data.
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const files = {
  "/": { src: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { src: "index.html", type: "text/html; charset=utf-8" },
  "/data/farms.js": { src: "data/farms.js", type: "application/javascript; charset=utf-8" },
  "/data/counties.js": { src: "data/counties.js", type: "application/javascript; charset=utf-8" },
  "/README.md": { src: "README.md", type: "text/markdown; charset=utf-8" },
};

const assets = {};
for (const [route, info] of Object.entries(files)) {
  const buf = fs.readFileSync(path.join(root, info.src));
  assets[route] = { b64: buf.toString("base64"), type: info.type };
}

const script = `// Auto-generated. Source: ${Object.values(files).map(f => f.src).join(", ")}
const ASSETS = ${JSON.stringify(assets)};

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const a = ASSETS[url.pathname] || ASSETS["/"];
    return new Response(b64ToBytes(a.b64), {
      headers: {
        "Content-Type": a.type,
        "Cache-Control": "public, max-age=300",
      },
    });
  },
};
`;

fs.writeFileSync(path.join(__dirname, "worker.js"), script);
const sizeMB = (Buffer.byteLength(script) / 1024 / 1024).toFixed(2);
console.log(`✓ Wrote build/worker.js (${sizeMB} MB)`);
console.log(`  Routes:`, Object.keys(files).join(", "));
