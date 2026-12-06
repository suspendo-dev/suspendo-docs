// Usage: node .github/scripts/link-check.mjs <docsDir> [--external]
//
// Checks the Markdown links of the docs sources. Internal links — a page or
// an anchor that does not exist — are hard failures (exit code 1). With
// --external, http(s) links are fetched too and the unreachable ones are
// reported as warnings; the job never fails on an external site being down.
//
// Anchor slugs follow the toc extension of Python-Markdown, which mkdocs
// uses by default: lower-case, everything but word characters, spaces and
// hyphens removed, spaces turned into hyphens.
import fs from 'node:fs';
import path from 'node:path';

const [docsDir, ...flags] = process.argv.slice(2);
if (!docsDir || !fs.existsSync(docsDir)) {
  console.error('usage: node link-check.mjs <docsDir> [--external]');
  process.exit(2);
}
const checkExternal = flags.includes('--external');

function slugify(text) {
  const stripped = text.replace(/<[^>]+>/g, '').replace(/[`*_]/g, '').trim().toLowerCase();
  return stripped.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

const anchorCache = new Map();
function anchorsOf(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const source = fs.readFileSync(file, 'utf8');
  const anchors = new Set();
  const seen = new Map();
  const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/gm;
  let match;
  while ((match = heading.exec(source)) !== null) {
    const slug = slugify(match[2]);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  for (const explicit of source.matchAll(/<(?:a|span)[^>]+(?:id|name)="([^"]+)"/g)) anchors.add(explicit[1]);
  anchorCache.set(file, anchors);
  return anchors;
}

const files = fs.readdirSync(docsDir).filter((name) => name.endsWith('.md'));
const failures = [];
const external = new Set();
let linksChecked = 0;

for (const file of files) {
  const source = fs.readFileSync(path.join(docsDir, file), 'utf8').replace(/```[\s\S]*?```/g, '');
  for (const match of source.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1];
    linksChecked += 1;
    if (/^(https?:|mailto:)/.test(target)) {
      if (/^https?:/.test(target)) external.add(target);
      continue;
    }
    const where = `${file} -> ${target}`;
    if (target.startsWith('/')) {
      failures.push(`site-absolute link (breaks under a subpath): ${where}`);
      continue;
    }
    const [page, anchor] = target.split('#');
    const destination = page ? path.join(docsDir, decodeURIComponent(page)) : path.join(docsDir, file);
    if (!fs.existsSync(destination)) {
      failures.push(`missing page: ${where}`);
      continue;
    }
    if (anchor && destination.endsWith('.md') && !anchorsOf(destination).has(decodeURIComponent(anchor))) {
      failures.push(`missing anchor: ${where}`);
    }
  }
}

console.log(`links checked: ${linksChecked} in ${files.length} pages; external: ${external.size}`);
for (const failure of failures) console.log(`FAIL ${failure}`);

if (checkExternal && external.size > 0) {
  const urls = [...external].sort();
  const warnings = [];
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const url = urls[next++];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(url, {
          redirect: 'follow',
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; suspendo-docs-link-check)' },
        });
        if (!response.ok) warnings.push(`HTTP ${response.status} ${url}`);
      } catch (error) {
        warnings.push(`${error.name} ${url}`);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log(`external links checked: ${urls.length}; unreachable: ${warnings.length}`);
  for (const warning of warnings) console.log(`WARN ${warning}`);
}

process.exit(failures.length > 0 ? 1 : 0);
