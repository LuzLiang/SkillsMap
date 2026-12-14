import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applySyncPlan,
  buildSyncPlan,
  formatSyncPlan,
  generateMetaSkillMarkdown,
  restoreAntigravitySkillsConfig
} from '../../src/sync';

describe('Meta-Skill & Safe Hot/Cold Sync Unit Tests', () => {
  let tempHome: string;
  let tempStore: string;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-sync-home-'));
    tempStore = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-sync-store-'));
  });

  afterEach(() => {
    for (const d of [tempHome, tempStore]) {
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it('builds compact Meta-Skill markdown with cold catalog summary', () => {
    const manyCold = Array.from({ length: 40 }, (_, i) => ({
      id: `cold-skill-${i}-very-long-identifier-name`,
      name: `Cold ${i}`,
      domain: `domain-${i % 15}`,
      path: `/tmp/${i}/SKILL.md`,
      sourceRoot: 'claude',
      sessions: 0,
      reads: 0,
      lastUsed: '',
      sources: [],
      estimatedTokens: 80
    }));

    const md = generateMetaSkillMarkdown(manyCold, 12);
    expect(md).toContain('name: skillsmap');
    expect(md).toContain('40 archived local skills');
    expect(md).toContain('12 hot skills remain preloaded');
    expect(md).toContain('skillsmap find');
    expect(md).toContain('more domains');
  });

  it('previews, applies with .bak backup, and restores Antigravity skills.json safely', async () => {
    const claudeSkills = path.join(tempHome, '.claude', 'skills');
    const agentsSkills = path.join(tempHome, '.agents', 'skills');
    const cfgDir = path.join(tempHome, '.gemini', 'config');

    fs.mkdirSync(path.join(claudeSkills, 'hot-skill'), { recursive: true });
    fs.mkdirSync(path.join(claudeSkills, 'cold-skill'), { recursive: true });
    fs.mkdirSync(path.join(claudeSkills, 'extra-skill'), { recursive: true });
    fs.mkdirSync(path.join(agentsSkills, 'local-helper'), { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    fs.writeFileSync(path.join(claudeSkills, 'hot-skill', 'SKILL.md'), '---\nname: hot-skill\ndescription: Hot\n---\n', 'utf8');
    fs.writeFileSync(path.join(claudeSkills, 'cold-skill', 'SKILL.md'), '---\nname: cold-skill\ndescription: Cold\n---\n', 'utf8');
    fs.writeFileSync(path.join(claudeSkills, 'extra-skill', 'SKILL.md'), '---\nname: extra-skill\ndescription: Extra\n---\n', 'utf8');
    fs.writeFileSync(path.join(agentsSkills, 'local-helper', 'SKILL.md'), '---\nname: local-helper\ndescription: Helper\n---\n', 'utf8');

    const skillsJsonPath = path.join(cfgDir, 'skills.json');
    const originalSkillsJson = JSON.stringify({ entries: [{ path: claudeSkills }] }, null, 2);
    fs.writeFileSync(skillsJsonPath, originalSkillsJson, 'utf8');

    // Log 1 usage of hot-skill
    const convLogDir = path.join(tempHome, '.gemini', 'antigravity', 'brain', 'c1', '.system_generated', 'logs');
    fs.mkdirSync(convLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(convLogDir, 'transcript.jsonl'),
      JSON.stringify({
        created_at: new Date().toISOString(),
        tool_calls: [{ name: 'read_file', args: { Path: path.join(claudeSkills, 'hot-skill', 'SKILL.md') } }]
      }),
      'utf8'
    );

    const plan = await buildSyncPlan({
      homeDir: tempHome,
      storeDir: tempStore,
      extraHot: ['extra-skill'],
      topHot: 10
    });

    expect(plan.applied).toBe(false);
    expect(plan.hotSkills.map(h => h.id)).toEqual(['extra-skill', 'hot-skill']);
    expect(plan.claudeIncludeOnly).toEqual(['extra-skill', 'hot-skill']);
    expect(plan.coldSkills.map(c => c.id)).toContain('cold-skill');
    expect(formatSyncPlan(plan)).toContain('[DRY-RUN PREVIEW]');
    expect(formatSyncPlan(plan)).toContain('cold skill(s) outside ~/.claude/skills');

    // Before apply, skills.json must remain untouched
    expect(fs.readFileSync(skillsJsonPath, 'utf8')).toBe(originalSkillsJson);

    const applied = await applySyncPlan(plan, { homeDir: tempHome, storeDir: tempStore });
    expect(applied.applied).toBe(true);
    expect(applied.backupPath).toBe(`${skillsJsonPath}.bak`);
    expect(fs.existsSync(plan.metaSkillPath)).toBe(true);
    expect(fs.existsSync(path.join(tempStore, 'tier-state.json'))).toBe(true);
    expect(formatSyncPlan(applied)).toContain('[APPLIED]');

    const updatedSkillsJson = JSON.parse(fs.readFileSync(skillsJsonPath, 'utf8'));
    expect(updatedSkillsJson.entries[0].include_only).toEqual(['extra-skill', 'hot-skill']);

    // Re-applying should NOT overwrite original .bak
    await applySyncPlan(plan, { homeDir: tempHome, storeDir: tempStore });
    expect(fs.readFileSync(`${skillsJsonPath}.bak`, 'utf8')).toBe(originalSkillsJson);

    // Restore reverts to originalSkillsJson
    const restored = await restoreAntigravitySkillsConfig(skillsJsonPath);
    expect(restored.restored).toBe(true);
    expect(fs.readFileSync(skillsJsonPath, 'utf8')).toBe(originalSkillsJson);

    await expect(restoreAntigravitySkillsConfig(path.join(tempHome, 'missing.json'))).rejects.toThrow(
      'Backup file not found'
    );
  });

  it('excludes enabled plugin duplicates from Hot tier, respects minSessions/topHot, and creates missing skills.json', async () => {
    const claudeSkills = path.join(tempHome, '.claude', 'skills');
    const pluginSkills = path.join(tempHome, '.gemini', 'config', 'plugins', 'stitch-design', 'skills');
    fs.mkdirSync(path.join(claudeSkills, 'dup-skill'), { recursive: true });
    fs.mkdirSync(path.join(claudeSkills, 'popular-1'), { recursive: true });
    fs.mkdirSync(path.join(claudeSkills, 'popular-2'), { recursive: true });
    fs.mkdirSync(path.join(pluginSkills, 'dup-skill'), { recursive: true });

    fs.writeFileSync(path.join(claudeSkills, 'dup-skill', 'SKILL.md'), '---\nname: dup-skill\ndescription: Dup\n---\n', 'utf8');
    fs.writeFileSync(path.join(claudeSkills, 'popular-1', 'SKILL.md'), '---\nname: popular-1\ndescription: P1\n---\n', 'utf8');
    fs.writeFileSync(path.join(claudeSkills, 'popular-2', 'SKILL.md'), '---\nname: popular-2\ndescription: P2\n---\n', 'utf8');
    fs.writeFileSync(path.join(pluginSkills, 'dup-skill', 'SKILL.md'), '---\nname: dup-skill\ndescription: Dup\n---\n', 'utf8');

    const logDir1 = path.join(tempHome, '.gemini', 'antigravity', 'brain', 'c1', '.system_generated', 'logs');
    const logDir2 = path.join(tempHome, '.gemini', 'antigravity', 'brain', 'c2', '.system_generated', 'logs');
    fs.mkdirSync(logDir1, { recursive: true });
    fs.mkdirSync(logDir2, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(logDir1, 'transcript.jsonl'),
      JSON.stringify({
        created_at: now,
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(claudeSkills, 'dup-skill', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(claudeSkills, 'popular-1', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(claudeSkills, 'popular-2', 'SKILL.md') } }
        ]
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(logDir2, 'transcript.jsonl'),
      JSON.stringify({
        created_at: now,
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(claudeSkills, 'popular-1', 'SKILL.md') } }
        ]
      }),
      'utf8'
    );

    // minSessions: 2 skips popular-2; topHot: 1 caps; dup-skill excluded because in enabled plugin
    const plan = await buildSyncPlan({
      homeDir: tempHome,
      storeDir: tempStore,
      minSessions: 2,
      topHot: 1
    });
    expect(plan.duplicateExcludes).toContain('dup-skill');
    expect(plan.hotSkills.map(h => h.id)).toEqual(['popular-1']);
    expect(formatSyncPlan(plan)).toContain('Skipped from Hot (already loaded by enabled plugins): dup-skill');

    // Apply when skills.json exists as empty object without entries array
    fs.writeFileSync(plan.antigravitySkillsJsonPath, '{}', 'utf8');
    const applied = await applySyncPlan(plan, { homeDir: tempHome, storeDir: tempStore });
    expect(applied.backupPath).toBe(`${plan.antigravitySkillsJsonPath}.bak`);
    expect(JSON.parse(fs.readFileSync(plan.antigravitySkillsJsonPath, 'utf8')).entries).toEqual([]);
    expect(formatSyncPlan(applied)).toContain('[APPLIED]');
  });
});
