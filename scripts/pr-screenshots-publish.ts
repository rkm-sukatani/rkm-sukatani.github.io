/**
 * Simpan PNG ke branch yatim (orphan) pr-screenshots dan perbarui satu komentar PR.
 * --dry-run: hanya buat komentar lokal, tanpa menulis ke GitHub.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Manifest } from "./pr-screenshots";

const MARKER = "<!-- rkm-pr-screenshots -->";
const BRANCH = "pr-screenshots";

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variabel ${name} wajib diisi.`);
  return v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dry = process.argv.includes("--dry-run");
  const dir = path.resolve(env("SCREENSHOT_DIR"));
  const repo = env("GITHUB_REPOSITORY");
  const pr = env("PR_NUMBER");
  const sha = env("HEAD_SHA");
  const baseSha = env("BASE_SHA");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Nama repositori tidak valid.");
  if (!/^\d+$/.test(pr)) throw new Error("Nomor PR tidak valid.");
  if (!/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{40}$/.test(baseSha)) throw new Error("SHA tidak valid.");

  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
  const images: string[] = [];
  for (const side of ["before", "after"] as const) {
    if (!manifest.available[side]) continue;
    for (const shot of manifest.shots) {
      if (!/^[a-z0-9-]+\.png$/.test(shot.file)) throw new Error(`Nama file tidak valid: ${shot.file}`);
      const rel = `${side}/${shot.file}`;
      const full = path.join(dir, rel);
      if (!fs.lstatSync(full).isFile()) throw new Error(`Bukan file biasa: ${rel}`);
      images.push(rel);
    }
  }

  if (!dry && process.env.IS_FORK === "true") {
    console.log("PR dari fork: penyimpanan ke branch dan komentar dilewati. Screenshot tersedia sebagai artifact.");
    return;
  }

  const render = (storageSha: string) => {
    const url = (side: "before" | "after", file: string) =>
      `https://raw.githubusercontent.com/${repo}/${storageSha}/pr-${pr}/${sha}/${side}/${file}`;
    const cell = (side: "before" | "after", file: string, label: string) => {
      if (!manifest.available[side]) return "Tidak tersedia";
      const u = url(side, file);
      return `<a href="${u}"><img src="${u}" alt="${label}" width="400"></a>`;
    };
    const row = (s: Manifest["shots"][number]) => {
      const label = `${s.route} (${s.locale.toUpperCase()}, ${s.viewport})`;
      return `| ${label} | ${cell("before", s.file, `Sebelum: ${label}`)} | ${cell("after", s.file, `Sesudah: ${label}`)} |`;
    };
    const table = (viewport: "desktop" | "mobile") =>
      [
        `| Halaman | Sebelum (main \`${baseSha.slice(0, 7)}\`) | Sesudah (PR \`${sha.slice(0, 7)}\`) |`,
        "| --- | --- | --- |",
        ...manifest.shots.filter((s) => s.viewport === viewport).map(row),
      ].join("\n");

    const lines = [
      MARKER,
      "## Screenshot UI: sebelum dan sesudah",
      "",
      "Klik gambar untuk membuka ukuran penuh.",
      "",
      "### Desktop (1280 px)",
      "",
      table("desktop"),
      "",
      "<details>",
      "<summary>Mobile (390 px)</summary>",
      "",
      table("mobile"),
      "",
      "</details>",
    ];
    if (manifest.totalBytes) {
      lines.push("", `${images.length} gambar, total ${(manifest.totalBytes / 1_000_000).toFixed(2)} MB.`);
    }
    if (process.env.RUN_URL) {
      lines.push("", `[Artifact dan log workflow](${process.env.RUN_URL})`);
    }
    return lines.join("\n") + "\n";
  };

  if (dry) {
    const target = path.join(dir, "..", "pr-comment-preview.md");
    fs.writeFileSync(target, render("0".repeat(40)));
    console.log(`Dry run: komentar ditulis ke ${target}`);
    return;
  }

  const token = env("GITHUB_TOKEN");
  const api = async (method: string, endpoint: string, body?: unknown): Promise<any> => {
    const res = await fetch(`https://api.github.com/repos/${repo}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${endpoint}: ${res.status} ${await res.text()}`);
    return res.json();
  };

  const current = await api("GET", `/pulls/${pr}`);
  if (current.head.sha !== sha) {
    console.log("PR sudah memiliki commit yang lebih baru; publikasi dilewati.");
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pr-screenshots-"));
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
  };
  const git = (...a: string[]) =>
    execFileSync("git", a, { cwd: tmp, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  try {
    git("init", "-q");
    git("config", "user.name", "github-actions[bot]");
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git("remote", "add", "origin", `https://github.com/${repo}.git`);

    let storageSha = "";
    for (let attempt = 1; attempt <= 4; attempt++) {
      // Mulai ulang dari keadaan terbaru branch penyimpanan pada setiap percobaan.
      for (const entry of fs.readdirSync(tmp)) {
        if (entry !== ".git") fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
      }
      const remote = git("ls-remote", "--heads", "origin", `refs/heads/${BRANCH}`);
      if (remote) {
        git("fetch", "-q", "--depth=1", "origin", `refs/heads/${BRANCH}`);
        git("checkout", "-q", "-f", "-B", BRANCH, "FETCH_HEAD");
        git("clean", "-q", "-fdx");
      } else {
        git("symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
        git("read-tree", "--empty");
      }

      // Simpan hanya screenshot terbaru untuk PR ini pada isi branch saat ini.
      fs.rmSync(path.join(tmp, `pr-${pr}`), { recursive: true, force: true });
      for (const rel of images) {
        const dest = path.join(tmp, `pr-${pr}`, sha, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(dir, rel), dest);
      }
      git("add", "-A");
      const changes = git("status", "--porcelain");
      if (changes) {
        git("commit", "-q", "-m", `Screenshot PR #${pr} untuk ${sha.slice(0, 7)}`);
      }
      storageSha = git("rev-parse", "HEAD");
      try {
        git("push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
        break;
      } catch (e) {
        if (attempt === 4) {
          const err = e as { stderr?: string };
          throw new Error(`Gagal menyimpan screenshot ke branch ${BRANCH}: ${err.stderr ?? String(e)}`);
        }
        console.warn(`Push ke ${BRANCH} gagal (percobaan ${attempt}); mencoba lagi.`);
        await sleep(attempt * 2000);
      }
    }

    const body = render(storageSha);
    let existing: { id: number; body?: string; user?: { login?: string } } | undefined;
    for (let page = 1; ; page++) {
      const comments = (await api("GET", `/issues/${pr}/comments?per_page=100&page=${page}`)) as Array<{
        id: number;
        body?: string;
        user?: { login?: string };
      }>;
      existing = comments.find((c) => c.user?.login === "github-actions[bot]" && c.body?.includes(MARKER));
      if (existing || comments.length < 100) break;
    }
    if (existing) {
      await api("PATCH", `/issues/comments/${existing.id}`, { body });
      console.log(`Komentar PR diperbarui: ${existing.id}`);
    } else {
      const created = await api("POST", `/issues/${pr}/comments`, { body });
      console.log(`Komentar PR dibuat: ${created.id}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
