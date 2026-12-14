import * as fs from 'fs';
import * as path from 'path';
import { buildBM25Index } from './registry';
import { DuplicateSkillEntry, ScanResult, ScannedSkillNode } from './types';
import { ensureStoreInitializedAsync, getHomeDir, getStoreDir, tokenize } from './utils';

const SKIP_WALK_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.next', '.turbo']);

export interface SkillDirSpec {
  dir: string;
  label: string;
}

export interface ParsedSkillFrontmatter {
  id: string;
  name: string;
  description: string;
  folderName: string;
}

/**
 * Strips matching outer single or double quotes from a YAML scalar value.
 */
function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Sanitizes a raw skill identifier into the SkillNode ID regex (`^[a-zA-Z0-9-_]+$`).
 */
export function sanitizeSkillId(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (cleaned) return cleaned;

  const fallbackCleaned = fallback
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (fallbackCleaned) return fallbackCleaned;

  return `skill-${Buffer.from(fallback || raw || 'skill').toString('hex').slice(0, 8)}`;
}

/**
 * Parses YAML frontmatter and body fallback from a SKILL.md file, handling single-line
 * values as well as folded/literal multi-line YAML scalars (`>-`, `>`, `|`, `|-`).
 */
export function parseSkillMarkdown(content: string, filePath: string): ParsedSkillFrontmatter {
  const parentDir = path.dirname(filePath);
  let folderName = path.basename(parentDir);
  if (folderName.toLowerCase() === 'skills') {
    folderName = path.basename(path.dirname(parentDir)) || folderName;
  }

  let parsedName = '';
  let parsedDesc = '';
  let bodyText = content;

  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    bodyText = content.slice(fmMatch[0].length);
    const lines = fmMatch[1].split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const keyMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!keyMatch) continue;

      const key = keyMatch[1].toLowerCase();
      const rawValue = keyMatch[2].trim();

      if (key === 'name' && rawValue) {
        parsedName = stripQuotes(rawValue);
        continue;
      }

      if (key === 'description') {
        const isBlockIndicator =
          rawValue === '' || rawValue === '>' || rawValue === '>-' || rawValue === '|' || rawValue === '|-';

        if (isBlockIndicator) {
          const collected: string[] = [];
          while (i + 1 < lines.length) {
            const nextLine = lines[i + 1];
            if (/^[a-zA-Z0-9_-]+:\s*/.test(nextLine)) {
              break;
            }
            i++;
            const trimmedNext = nextLine.trim();
            if (trimmedNext) {
              collected.push(trimmedNext);
            }
          }
          parsedDesc = stripQuotes(collected.join(' '));
        } else {
          const collected = [stripQuotes(rawValue)];
          while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
            i++;
            collected.push(lines[i].trim());
          }
          parsedDesc = stripQuotes(collected.join(' '));
        }
      }
    }
  }

  if (!parsedDesc) {
    const bodyLines = bodyText.split(/\r?\n/);
    for (const rawLine of bodyLines) {
      const t = rawLine.trim();
      if (!t || t.startsWith('#') || t.startsWith('```') || t === '---') continue;
      parsedDesc = t.slice(0, 240);
      break;
    }
  }

  const name = parsedName || folderName;
  const idSource = /^[a-zA-Z0-9-_:\s.]+$/.test(name) ? name : folderName;
  const id = sanitizeSkillId(idSource, folderName);

  return {
    id,
    name,
    description: parsedDesc.replace(/\s+/g, ' ').trim(),
    folderName
  };
}

/**
 * Classifies a skill into a concise domain bucket for overview indexing and filtering.
 */
export function inferDomain(id: string, name: string, description: string): string {
  const text = `${id} ${name} ${description}`.toLowerCase();

  if (/\b(cloudflare|wrangler|durable[- ]objects?|turnstile|workers?|basin|k2|sandbox)\b/.test(text)) {
    return 'cloudflare';
  }
  if (/\b(gsap|remotion|threejs|three\.js|svg|motion|animation|animate|disney|lottie)\b|动画|动效|序列帧|聚光灯/.test(text)) {
    return 'animation';
  }
  if (/\b(ffmpeg|video|audio|reels|youtube|yt-dlp|whisper|podcast)\b|视频|剪辑|字幕|调音|配音|生图|生视频|图像生成/.test(text)) {
    return 'media';
  }
  if (/\b(cheat-|zackfilms|script|storyboard|persona|trends|retro|benchmark|markitdown|writing)\b|脚本|分镜|选题|对标|复盘|文案/.test(text)) {
    return 'content';
  }
  if (/\b(shadcn|react|vite|tailwind|sonner|ui|ux|design|stitch|frontend|css|html|component|nextjs|playground)\b|界面|前端|组件/.test(text)) {
    return 'frontend';
  }
  if (/\b(tdd|test|vitest|jest|debug|diagnos|review|code-review|verify|qa|ponytail)\b|测试|调试|审查/.test(text)) {
    return 'testing';
  }
  if (/\b(git|github|worktree|branch|merge|commit|rebase)\b/.test(text)) {
    return 'vcs';
  }
  if (/\b(agent|subagent|swarm|mcp|skill|plugin|hook|claude|antigravity|agy|workflow|prompt|brainstorm|plan)\b/.test(text)) {
    return 'agents';
  }
  if (/\b(m5|esp32|cardputer|micropython|harmony|arkts|deveco|hdc|arduino)\b|硬件|固件/.test(text)) {
    return 'hardware';
  }
  if (/\b(playwright|browser|web-access|cdp|crawl|scrape|fetch|puppeteer|url|seo)\b|网页|联网|抓取/.test(text)) {
    return 'web';
  }
  if (/\b(sql|postgres|mysql|sqlite|supabase|database|nosql|mongo)\b|数据库/.test(text)) {
    return 'database';
  }
  return 'general';
}

/**
 * Extracts compact bilingual search tags from skill metadata.
 */
export function extractTags(id: string, name: string, description: string): string[] {
  const tags = new Set<string>();

  for (const part of `${id} ${name}`.toLowerCase().split(/[-_\s:/]+/)) {
    if (part.length >= 2) tags.add(part);
  }

  const triggerMatch = description.match(/触发词[:：]\s*([^\n。]+)/);
  if (triggerMatch) {
    for (const q of triggerMatch[1].matchAll(/["“'`]([^"”'`]{2,24})["”'`]/g)) {
      tags.add(q[1].toLowerCase().trim());
    }
  }

  for (const tok of tokenize(`${name} ${description}`)) {
    if (tags.size >= 12) break;
    if (tok.length >= 2) tags.add(tok);
  }

  return Array.from(tags).slice(0, 12);
}

/**
 * Returns default local skill directories present on this machine.
 */
export function getDefaultSkillDirs(homeDir: string = getHomeDir()): SkillDirSpec[] {
  const candidates: SkillDirSpec[] = [
    { dir: path.join(homeDir, '.claude', 'skills'), label: 'claude' },
    { dir: path.join(homeDir, '.agents', 'skills'), label: 'agents' },
    { dir: path.join(homeDir, '.gemini', 'antigravity', 'skills'), label: 'antigravity-local' },
    { dir: path.join(homeDir, '.skillsmap', 'archive'), label: 'archive' }
  ];
  return candidates.filter(c => fs.existsSync(c.dir));
}

async function walkSkillFiles(dir: string, depth: number = 0, out: string[] = []): Promise<string[]> {
  if (depth > 3) return out;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_WALK_DIRS.has(entry.name)) continue;
      await walkSkillFiles(fullPath, depth + 1, out);
    } else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
      out.push(fullPath);
    }
  }
  return out;
}

/**
 * Scans local SKILL.md directories directly without requiring skill.json manifests.
 */
export async function scanLocalSkills(options: {
  dirs?: string[];
  homeDir?: string;
  includeSelf?: boolean;
} = {}): Promise<ScanResult> {
  const homeDir = options.homeDir || getHomeDir();
  const dirSpecs: SkillDirSpec[] =
    options.dirs && options.dirs.length > 0
      ? options.dirs.map(d => {
          const resolved = path.resolve(d);
          return { dir: resolved, label: path.basename(resolved) || resolved };
        })
      : getDefaultSkillDirs(homeDir);

  const skills: ScannedSkillNode[] = [];
  const byId = new Map<string, ScannedSkillNode>();
  const duplicateMap = new Map<string, DuplicateSkillEntry>();

  for (const spec of dirSpecs) {
    if (!fs.existsSync(spec.dir)) continue;
    const files = await walkSkillFiles(spec.dir);

    for (const filePath of files) {
      let content: string;
      try {
        content = await fs.promises.readFile(filePath, 'utf8');
      } catch {
        continue;
      }

      const parsed = parseSkillMarkdown(content, filePath);
      if (!options.includeSelf && parsed.id === 'skillsmap') {
        continue;
      }

      const existing = byId.get(parsed.id);
      if (existing) {
        const dup = duplicateMap.get(parsed.id) || {
          id: parsed.id,
          primaryPath: existing.path,
          duplicatePaths: []
        };
        dup.duplicatePaths.push(filePath);
        duplicateMap.set(parsed.id, dup);
        continue;
      }

      const domain = inferDomain(parsed.id, parsed.name, parsed.description);
      const tags = extractTags(parsed.id, parsed.name, parsed.description);
      const estimatedTokens = Math.ceil(
        (parsed.name.length + filePath.length + parsed.description.length + 12) / 3.5
      );

      const node: ScannedSkillNode = {
        id: parsed.id,
        name: parsed.name,
        description: parsed.description || parsed.name,
        path: filePath,
        tags,
        domain,
        category: domain,
        sourceRoot: spec.label,
        folderName: parsed.folderName,
        estimatedTokens
      };

      byId.set(node.id, node);
      skills.push(node);
    }
  }

  return {
    skills,
    duplicates: Array.from(duplicateMap.values()),
    scannedDirs: dirSpecs.map(d => d.dir),
    scannedAt: new Date().toISOString()
  };
}

/**
 * Persists a scanned SKILL.md catalog and its BM25 index to the SkillsMap store directory.
 */
export async function saveScanCatalog(
  result: ScanResult,
  storeDir?: string
): Promise<{ configPath: string; indexPath: string }> {
  const targetStoreDir = storeDir ? path.resolve(storeDir) : getStoreDir();
  await ensureStoreInitializedAsync(targetStoreDir);

  const configPath = path.join(targetStoreDir, 'skillsmap.json');
  const indexPath = path.join(targetStoreDir, 'skillsmap.index.json');

  const catalogPayload = {
    version: 2,
    scannedAt: result.scannedAt,
    skills: result.skills
  };

  await fs.promises.writeFile(configPath, JSON.stringify(catalogPayload, null, 2), 'utf8');
  const bm25Index = buildBM25Index(result.skills);
  await fs.promises.writeFile(indexPath, JSON.stringify(bm25Index, null, 2), 'utf8');

  return { configPath, indexPath };
}
