import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  extractTags,
  getDefaultSkillDirs,
  inferDomain,
  parseSkillMarkdown,
  sanitizeSkillId,
  saveScanCatalog,
  scanLocalSkills
} from '../../src/scanner';

describe('SKILL.md Scanner Unit Tests', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-scanner-'));
  });

  afterEach(() => {
    if (fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('sanitizes skill IDs cleanly including non-ASCII fallback', () => {
    expect(sanitizeSkillId('stitch::generate-design', 'fallback')).toBe('stitch-generate-design');
    expect(sanitizeSkillId('中文名称', 'my-folder')).toBe('my-folder');
    expect(sanitizeSkillId('中文', '中文文件夹')).toMatch(/^skill-[0-9a-f]{8}$/);
  });

  it('parses single-line, folded (>-), literal (|), indented, and body-fallback SKILL.md', () => {
    const folded = `---
name: "web-access"
description: >-
  所有联网操作必须通过此 skill 处理，
  包括搜索与抓取。
---
# Body`;
    const p1 = parseSkillMarkdown(folded, '/tmp/web-access/SKILL.md');
    expect(p1.id).toBe('web-access');
    expect(p1.name).toBe('web-access');
    expect(p1.description).toBe('所有联网操作必须通过此 skill 处理， 包括搜索与抓取。');

    const indented = `---
name: custom-skill
description: First line
  second line continuation
extra: ignore
---`;
    const p2 = parseSkillMarkdown(indented, '/tmp/plugins/my-plug/skills/SKILL.md');
    expect(p2.folderName).toBe('my-plug');
    expect(p2.description).toBe('First line second line continuation');

    const noFm = `# Heading\n\nFirst body paragraph describing the skill.`;
    const p3 = parseSkillMarkdown(noFm, '/tmp/plain-skill/SKILL.md');
    expect(p3.id).toBe('plain-skill');
    expect(p3.description).toBe('First body paragraph describing the skill.');
  });

  it('infers domains across technical and Chinese content categories', () => {
    expect(inferDomain('wrangler', 'Wrangler', 'Deploy Cloudflare Workers')).toBe('cloudflare');
    expect(inferDomain('gsap-core', 'GSAP', 'SVG animation & motion')).toBe('animation');
    expect(inferDomain('june-reels-edit', 'June', '剪辑 Instagram Reels 视频和字幕')).toBe('media');
    expect(inferDomain('zackfilms-script', 'Zack', '分镜脚本生成')).toBe('content');
    expect(inferDomain('shadcn', 'shadcn', 'React Tailwind UI components')).toBe('frontend');
    expect(inferDomain('tdd', 'TDD', 'Test-driven debugging & code review')).toBe('testing');
    expect(inferDomain('using-git-worktrees', 'Git', 'Manage git branches and PRs')).toBe('vcs');
    expect(inferDomain('agent-dev', 'Agent', 'Author subagent and MCP hooks')).toBe('agents');
    expect(inferDomain('m5-onboard', 'M5', 'ESP32 MicroPython firmware')).toBe('hardware');
    expect(inferDomain('playwright-cli', 'Playwright', 'Browser automation & scraping')).toBe('web');
    expect(inferDomain('pg-helper', 'PG', 'Postgres SQL database queries')).toBe('database');
    expect(inferDomain('misc', 'Misc', 'Something completely unrelated')).toBe('general');
  });

  it('extracts bilingual tags including Chinese trigger keywords', () => {
    const tags = extractTags(
      'agnes-image',
      'Agnes Image',
      '图像生成工具。触发词："生图"/"画一个"/"图改图"'
    );
    expect(tags).toContain('agnes');
    expect(tags).toContain('image');
    expect(tags).toContain('生图');
    expect(tags).toContain('画一个');
  });

  it('scans local directories, skips node_modules and duplicates, and saves catalog', async () => {
    const dirA = path.join(tempRoot, '.claude', 'skills');
    const dirB = path.join(tempRoot, '.agents', 'skills');
    const storeDir = path.join(tempRoot, '.skillsmap');

    fs.mkdirSync(path.join(dirA, 'video-edit'), { recursive: true });
    fs.mkdirSync(path.join(dirA, 'node_modules', 'ignored'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'video-edit'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'skillsmap'), { recursive: true });

    fs.writeFileSync(
      path.join(dirA, 'video-edit', 'SKILL.md'),
      '---\nname: video-edit\ndescription: 视频剪辑与调音工具\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirA, 'node_modules', 'ignored', 'SKILL.md'),
      '---\nname: ignored\ndescription: should skip\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirB, 'video-edit', 'SKILL.md'),
      '---\nname: video-edit\ndescription: duplicate\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirB, 'skillsmap', 'SKILL.md'),
      '---\nname: skillsmap\ndescription: self\n---\n',
      'utf8'
    );

    const defaults = getDefaultSkillDirs(tempRoot);
    expect(defaults.map(d => d.label)).toEqual(['claude', 'agents']);

    const scanRes = await scanLocalSkills({ homeDir: tempRoot });
    expect(scanRes.skills).toHaveLength(1);
    expect(scanRes.skills[0].id).toBe('video-edit');
    expect(scanRes.duplicates).toHaveLength(1);
    expect(scanRes.duplicates[0].duplicatePaths[0]).toContain('video-edit');

    const withSelf = await scanLocalSkills({ homeDir: tempRoot, includeSelf: true });
    expect(withSelf.skills.some(s => s.id === 'skillsmap')).toBe(true);

    const saved = await saveScanCatalog(scanRes, storeDir);
    expect(fs.existsSync(saved.configPath)).toBe(true);
    expect(fs.existsSync(saved.indexPath)).toBe(true);
  });
});
