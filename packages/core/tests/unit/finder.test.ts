import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findSkills, formatFindResult, loadHotSkillIds } from '../../src/finder';
import { ScannedSkillNode } from '../../src/types';
import { tokenize } from '../../src/utils';

describe('Bilingual Tokenizer & Finder Unit Tests', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-finder-'));
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('tokenizes mixed Chinese and English strings while filtering stopwords', () => {
    const tokens = tokenize('帮我剪辑一个Instagram Reels视频');
    expect(tokens).toContain('剪辑');
    expect(tokens).toContain('instagram');
    expect(tokens).toContain('reels');
    expect(tokens).toContain('视频');
    expect(tokens).not.toContain('帮我');
    expect(tokens).not.toContain('一个');

    expect(tokenize('画')).toEqual(['画']);
    expect(tokenize('的')).toEqual([]);
  });

  const sampleCatalog: ScannedSkillNode[] = [
    {
      id: 'june-reels-edit',
      name: 'june-reels-edit',
      description: 'Edit Instagram Reels videos, trim clips, burn ASS captions and normalize audio.',
      path: 'D:/skills/june-reels-edit/SKILL.md',
      tags: ['reels', 'instagram', 'video', 'captions'],
      domain: 'media',
      category: 'media'
    },
    {
      id: 'turnstile-spin',
      name: 'turnstile-spin',
      description: 'Set up Cloudflare Turnstile bot verification in frontend and backend.',
      path: 'D:/skills/turnstile-spin/SKILL.md',
      tags: ['cloudflare', 'turnstile', 'bot'],
      domain: 'cloudflare',
      category: 'cloudflare'
    },
    {
      id: 'agnes-video',
      name: 'agnes-video',
      description: 'Agnes AI 视频生成、文生视频、图生视频与关键帧动画工具。',
      path: 'D:/skills/agnes-video/SKILL.md',
      tags: ['agnes', '视频生成', '动画'],
      domain: 'media',
      category: 'media'
    }
  ];

  it('ranks bilingual Chinese and English queries accurately', () => {
    const cnRes = findSkills('帮我做图生视频动画', sampleCatalog);
    expect(cnRes.matches.length).toBeGreaterThan(0);
    expect(cnRes.matches[0].id).toBe('agnes-video');

    const enRes = findSkills('cloudflare turnstile', sampleCatalog);
    expect(enRes.matches[0].id).toBe('turnstile-spin');

    const exactRes = findSkills('june-reels-edit', sampleCatalog);
    expect(exactRes.matches[0].id).toBe('june-reels-edit');
    expect(exactRes.matches[0].score).toBe(1);
  });

  it('supports domain filter, coldOnly filter, empty query, and formatting', async () => {
    const hotSet = new Set(['june-reels-edit']);
    const coldRes = findSkills('video', sampleCatalog, { coldOnly: true, hotSet, domain: 'media' });
    expect(coldRes.matches.every(m => m.id !== 'june-reels-edit')).toBe(true);

    const emptyRes = findSkills('', sampleCatalog);
    expect(emptyRes.matches).toEqual([]);
    expect(formatFindResult(emptyRes, 'text')).toContain('0 matches');
    expect(formatFindResult(emptyRes, 'text')).toContain('Available domains: cloudflare, media');

    const textOut = formatFindResult(findSkills('turnstile', sampleCatalog, { hotSet }), 'text');
    expect(textOut).toContain('turnstile-spin [cold | cloudflare');
    expect(textOut).toContain('Path: D:/skills/turnstile-spin/SKILL.md');

    const jsonOut = formatFindResult(findSkills('turnstile', sampleCatalog), 'json');
    expect(JSON.parse(jsonOut).matches[0].id).toBe('turnstile-spin');

    // Empty catalog, no-match query, tie-breaking, long description truncation, explicit bm25Index
    const noMatch = findSkills('nonexistent-xyz', []);
    expect(formatFindResult(noMatch, 'text')).toMatch(
      /^SkillsMap: 0 matches for "nonexistent-xyz" \(0 indexed, \d+ms\)\.$/
    );

    const longSkills: ScannedSkillNode[] = [
      {
        id: 'zeta-skill',
        name: 'zeta-skill',
        description: `视频剪辑 动画字幕 ${'long-word '.repeat(25)}`,
        path: 'D:/z/SKILL.md',
        tags: ['视频', '剪辑'],
        domain: 'media',
        category: 'media'
      },
      {
        id: 'alpha-skill',
        name: 'alpha-skill',
        description: `视频剪辑 动画字幕 ${'long-word '.repeat(25)}`,
        path: 'D:/a/SKILL.md',
        tags: ['视频', '剪辑'],
        domain: 'media',
        category: 'media'
      }
    ];
    const longRes = findSkills('视频剪辑 动画字幕', longSkills);
    expect(longRes.matches).toHaveLength(2);
    expect(longRes.matches[0].id).toBe('alpha-skill');
    expect(longRes.matches[0].summary.endsWith('...')).toBe(true);
    expect(longRes.matches[0].summary.length).toBeLessThanOrEqual(140);

    // Different scores sort descending
    const multiMatch = findSkills('video', sampleCatalog);
    expect(multiMatch.matches.length).toBeGreaterThanOrEqual(2);
    expect(multiMatch.matches[0].score).toBeGreaterThanOrEqual(multiMatch.matches[1].score);

    const tierFile = path.join(tempDir, 'tier-state.json');
    fs.writeFileSync(tierFile, JSON.stringify({ hotIds: ['agnes-video'] }), 'utf8');
    const loadedHot = await loadHotSkillIds(tempDir);
    expect(loadedHot.has('agnes-video')).toBe(true);
    expect((await loadHotSkillIds(path.join(tempDir, 'missing'))).size).toBe(0);
  });
});
