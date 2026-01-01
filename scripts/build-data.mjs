#!/usr/bin/env node
// Builds data.json for the pq-cybarg project catalog.
//
// Pulls every public repository for the account, plus its description, topics,
// language, homepage, a SANITIZED README excerpt, and the latest release with a
// best-guess primary download asset. No identity-bearing data is emitted — only
// public repository metadata.
//
// Run locally:   GH_TOKEN=$(gh auth token) node scripts/build-data.mjs
// In CI:         GITHUB_TOKEN is provided by actions/github-script's token.

import { writeFile } from "node:fs/promises";

const USER = process.env.CATALOG_USER || "pq-cybarg";
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const OUT = process.env.CATALOG_OUT || "data.json";

const API = "https://api.github.com";
const headers = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": `${USER}-catalog-builder`,
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

async function gh(path, accept) {
  const res = await fetch(`${API}${path}`, {
    headers: accept ? { ...headers, Accept: accept } : headers,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}: ${await res.text()}`);
  return res;
}

// --- README -> plain-text excerpt (defense-in-depth sanitization) -----------
function readmeToExcerpt(md, max = 700) {
  if (!md) return "";
  let t = md;
  t = t.replace(/```[\s\S]*?```/g, " ");        // fenced code blocks
  t = t.replace(/`[^`]*`/g, " ");                // inline code
  t = t.replace(/<!--[\s\S]*?-->/g, " ");        // html comments
  t = t.replace(/<[^>]+>/g, " ");                // html tags
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");   // images / badges
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"); // links -> text
  t = t.replace(/^#{1,6}\s*/gm, "");             // headings
  t = t.replace(/^\s*>\s?/gm, "");               // blockquotes
  t = t.replace(/^\s*[-*+]\s+/gm, "• ");         // bullets
  t = t.replace(/[*_~|#>]/g, " ");               // stray md punctuation
  t = t.replace(/https?:\/\/\S+/g, " ");         // raw urls
  t = t.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const dot = cut.lastIndexOf(". ");
  return (dot > max * 0.5 ? cut.slice(0, dot + 1) : cut).trim() + " …";
}

const CHECKSUM = /\.(sha\d*(-\d+)?|sha3-\d+|sig|asc|pem|minisig|txt|sums?)$/i;
const PREFERRED = [
  ".apk", ".dmg", ".exe", ".msi", ".appimage", ".deb", ".rpm",
  ".pkg", ".tar.gz", ".tgz", ".tar.xz", ".zip", ".whl",
];
function pickPrimaryAsset(assets) {
  const usable = assets.filter((a) => !CHECKSUM.test(a.name));
  for (const ext of PREFERRED) {
    const hit = usable.find((a) => a.name.toLowerCase().endsWith(ext));
    if (hit) return hit;
  }
  return usable[0] || assets[0] || null;
}

async function getLatestRelease(repo) {
  const res = await gh(`/repos/${USER}/${repo}/releases/latest`);
  if (!res) return null;
  const r = await res.json();
  const primary = pickPrimaryAsset(r.assets || []);
  return {
    tag: r.tag_name,
    name: r.name || r.tag_name,
    url: r.html_url,
    publishedAt: r.published_at,
    primaryAsset: primary
      ? { name: primary.name, url: primary.browser_download_url, size: primary.size }
      : null,
    assetCount: (r.assets || []).length,
    sourceZip: `https://github.com/${USER}/${repo}/archive/refs/tags/${encodeURIComponent(r.tag_name)}.zip`,
  };
}

async function getReadmeExcerpt(repo) {
  const res = await gh(`/repos/${USER}/${repo}/readme`, "application/vnd.github.raw");
  if (!res) return "";
  return readmeToExcerpt(await res.text());
}

async function listRepos() {
  const repos = [];
  for (let page = 1; page <= 5; page++) {
    const res = await gh(`/users/${USER}/repos?per_page=100&page=${page}&sort=pushed&type=owner`);
    const batch = await res.json();
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  // Drop private repos and the "special" account repos (profile + this site).
  const SPECIAL = new Set([USER.toLowerCase(), `${USER.toLowerCase()}.github.io`, ".github"]);
  return repos.filter((r) => !r.private && !SPECIAL.has(r.name.toLowerCase()));
}

async function main() {
  const raw = await listRepos();
  const repos = [];
  for (const r of raw) {
    const [readmeExcerpt, latestRelease] = await Promise.all([
      getReadmeExcerpt(r.name),
      getLatestRelease(r.name),
    ]);
    repos.push({
      name: r.name,
      description: r.description || "",
      url: r.html_url,
      homepage: r.homepage || "",
      language: r.language || "",
      topics: r.topics || [],
      stars: r.stargazers_count || 0,
      pushedAt: r.pushed_at,
      fork: !!r.fork,
      archived: !!r.archived,
      defaultBranch: r.default_branch || "main",
      sourceZipDefault: `https://github.com/${USER}/${r.name}/archive/refs/heads/${r.default_branch || "main"}.zip`,
      readmeExcerpt,
      latestRelease,
    });
  }

  // originals first (by push recency), forks last
  repos.sort((a, b) => {
    if (a.fork !== b.fork) return a.fork ? 1 : -1;
    return new Date(b.pushedAt) - new Date(a.pushedAt);
  });

  const data = {
    generatedAt: new Date().toISOString(),
    user: { login: USER, profile: `https://github.com/${USER}` },
    counts: {
      total: repos.length,
      originals: repos.filter((r) => !r.fork).length,
      forks: repos.filter((r) => r.fork).length,
      withReleases: repos.filter((r) => r.latestRelease).length,
    },
    repos,
  };

  await writeFile(OUT, JSON.stringify(data, null, 2) + "\n");
  console.log(`Wrote ${OUT}: ${repos.length} repos (${data.counts.originals} originals, ${data.counts.forks} forks, ${data.counts.withReleases} with releases).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
