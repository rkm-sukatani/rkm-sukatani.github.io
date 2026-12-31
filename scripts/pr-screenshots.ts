/**
 * Ambil screenshot sebelum/sesudah dari dua hasil build.
 * Pemakaian: bun scripts/pr-screenshots.ts --before <dir-base> --after <dir-head> --out <dir>
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";

type Side = "before" | "after";
type Locale = "id" | "en" | "ar";

export interface Shot {
  id: string;
  route: string;
  viewport: "desktop" | "mobile";
  locale: Locale;
  file: string;
}

export interface Manifest {
  shots: Shot[];
  available: Record<Side, boolean>;
  totalBytes?: number;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function args(): Record<string, string> {
  const out: Record<string, string> = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 2) {
    if (!a[i]?.startsWith("--") || a[i + 1] === undefined) {
      throw new Error(`Argumen tidak valid: ${a[i] ?? ""}`);
    }
    out[a[i].slice(2)] = a[i + 1];
  }
  return out;
}

/** Satu kali untuk beranda (mencakup keuangan, rencana, dan bagian lain), plus halaman AD/ART. */
function routesToCapture(): string[] {
  const config = fs.readFileSync(path.resolve(import.meta.dirname, "../vite.config.ts"), "utf8");
  const block = config.match(/const\s+SPA_ROUTES\s*=\s*\[([\s\S]*?)\]/);
  const defined = block
    ? [...block[1].replace(/\/\/.*$/gm, "").matchAll(/["']([^"']+)["']/g)].map((m) => m[1])
    : [];
  if (!defined.includes("ad-art")) {
    console.warn("Peringatan: rute ad-art tidak ditemukan di SPA_ROUTES.");
  }
  return ["/", "/ad-art/"];
}

function serve(dist: string): Promise<{ origin: string; close: () => Promise<void> }> {
  const root = path.resolve(dist);
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
      let file = path.resolve(root, "." + pathname);
      if (file !== root && !file.startsWith(root + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) file = path.join(root, "index.html");
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(file).pipe(res);
    } catch {
      res.writeHead(400).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;

async function main() {
  const started = Date.now();
  const opt = args();
  if (!opt.after || !opt.out) {
    throw new Error("Pemakaian: bun scripts/pr-screenshots.ts [--before <dir>] --after <dir> --out <dir>");
  }
  const out = path.resolve(opt.out);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const shots: Shot[] = [];
  for (const viewport of ["desktop", "mobile"] as const) {
    for (const route of routesToCapture()) {
      const slug = route === "/" ? "beranda" : route.replaceAll("/", "");
      const id = `${slug}-id-${viewport}`;
      shots.push({ id, route, viewport, locale: "id", file: `${id}.png` });
    }
    // Terjemahan cukup difoto pada desktop agar jumlah dan ukuran gambar tetap ringkas.
    if (viewport === "desktop") {
      for (const locale of ["en", "ar"] as const) {
        const id = `beranda-${locale}-${viewport}`;
        shots.push({ id, route: "/", viewport, locale, file: `${id}.png` });
      }
    }
  }

  const dirs: Record<Side, string | undefined> = {
    before: opt.before ? path.resolve(opt.before) : undefined,
    after: path.resolve(opt.after),
  };
  const available = { before: false, after: false };
  for (const side of ["before", "after"] as const) {
    const dir = dirs[side];
    available[side] = !!dir && fs.existsSync(path.join(dir, "index.html"));
  }
  if (!available.after) throw new Error(`Build sesudah tidak ditemukan: ${dirs.after}`);

  const servers: Partial<Record<Side, Awaited<ReturnType<typeof serve>>>> = {};
  let browser: Browser | undefined;
  try {
    for (const side of ["before", "after"] as const) {
      if (available[side]) {
        servers[side] = await serve(dirs[side]!);
        fs.mkdirSync(path.join(out, side), { recursive: true });
      }
    }
    browser = await chromium.launch();
    const br = browser;
    const tasks: Array<{ side: Side; shot: Shot }> = [];
    for (const side of ["before", "after"] as const) {
      if (available[side]) for (const shot of shots) tasks.push({ side, shot });
    }

    let next = 0;
    const errors: string[] = [];
    async function worker() {
      while (next < tasks.length) {
        const { side, shot } = tasks[next++];
        const origin = servers[side]!.origin;
        const context = await br.newContext({
          viewport: VIEWPORTS[shot.viewport],
          deviceScaleFactor: 1,
          isMobile: shot.viewport === "mobile",
          hasTouch: shot.viewport === "mobile",
          reducedMotion: "reduce",
          serviceWorkers: "block",
        });
        try {
          await context.route("**/*", async (route) => {
            const url = route.request().url();
            if (url.startsWith(origin + "/") || url.startsWith("data:") || url.startsWith("blob:")) {
              await route.continue();
            } else {
              await route.abort("blockedbyclient");
            }
          });
          await context.addInitScript((locale) => {
            try {
              localStorage.setItem("rkm-locale", locale);
            } catch {
              /* abaikan */
            }
          }, shot.locale);
          const page = await context.newPage();
          page.setDefaultTimeout(30000);
          const pageErrors: string[] = [];
          page.on("pageerror", (e) => pageErrors.push(e.message));
          await page.goto(origin + shot.route, { waitUntil: "load" });
          await page.waitForFunction(
            (locale) =>
              document.documentElement.lang === locale &&
              (document.getElementById("root")?.childElementCount ?? 0) > 0 &&
              !!document.querySelector("main"),
            shot.locale,
          );
          await page.evaluate(async () => {
            await document.fonts.ready;
            // Muat semua gambar lazy-load agar tampil pada screenshot satu halaman penuh.
            const images = [...document.images];
            for (const img of images) img.loading = "eager";
            await Promise.all(
              images.map((img) =>
                img.complete
                  ? Promise.resolve()
                  : new Promise<void>((done) => {
                      const timer = setTimeout(done, 5000);
                      const finish = () => {
                        clearTimeout(timer);
                        done();
                      };
                      img.addEventListener("load", finish, { once: true });
                      img.addEventListener("error", finish, { once: true });
                    }),
              ),
            );
          });
          // Beri waktu untuk scroll awal aplikasi, lalu selesaikan animasi scroll.
          await page.waitForTimeout(400);
          await page.evaluate(() => {
            document.documentElement.style.scrollBehavior = "auto";
            window.scrollTo({ top: 0, behavior: "instant" });
          });
          await page.waitForTimeout(150);
          const png = await page.screenshot({
            fullPage: true,
            type: "png",
            animations: "disabled",
            caret: "hide",
          });
          // PNG berpalet: jauh lebih kecil, teks tetap tajam.
          const compressed = await sharp(png, { limitInputPixels: false })
            .png({ palette: true, quality: 80, colours: 128, dither: 0, compressionLevel: 9, effort: 7 })
            .toBuffer();
          fs.writeFileSync(path.join(out, side, shot.file), compressed);
          if (pageErrors.length) {
            console.warn(`[${side}] ${shot.id}: kesalahan halaman: ${pageErrors.join(" | ")}`);
          }
          console.log(`[${side}] ${shot.file}`);
        } catch (e) {
          errors.push(`[${side}] ${shot.id}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          await context.close();
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, () => worker()));
    if (errors.length) throw new Error(`Gagal mengambil screenshot:\n${errors.join("\n")}`);
  } finally {
    await browser?.close();
    await Promise.all(Object.values(servers).map((s) => s?.close()));
  }

  let totalBytes = 0;
  let count = 0;
  for (const side of ["before", "after"] as const) {
    if (!available[side]) continue;
    for (const shot of shots) {
      totalBytes += fs.statSync(path.join(out, side, shot.file)).size;
      count++;
    }
  }
  const manifest: Manifest = { shots, available, totalBytes };
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`${count} gambar, total ${(totalBytes / 1_000_000).toFixed(2)} MB.`);
  console.log(`Selesai dalam ${((Date.now() - started) / 1000).toFixed(1)} detik.`);
}

await main();
