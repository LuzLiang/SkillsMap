import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectUsageStats, formatStatsReport } from '../../src/stats';

describe('Offline Usage Stats Unit Tests', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-stats-'));
  });

  afterEach(() => {
    if (fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('aggregates Antigravity and Claude Code usage, Turn-1 tokens, and enabled plugin duplicates', async () => {
    const claudeSkills = path.join(tempHome, '.claude', 'skills');
    fs.mkdirSync(path.join(claudeSkills, 'web-access'), { recursive: true });
    fs.mkdirSync(path.join(claudeSkills, 'unused-tool'), { recursive: true });
    fs.mkdirSync(path.join(claudeSkills, 'design-md'), { recursive: true });

    fs.writeFileSync(
      path.join(claudeSkills, 'web-access', 'SKILL.md'),
      '---\nname: web-access\ndescription: Browse and fetch web pages\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(claudeSkills, 'unused-tool', 'SKILL.md'),
      '---\nname: unused-tool\ndescription: Never invoked skill\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(claudeSkills, 'design-md', 'SKILL.md'),
      '---\nname: design-md\ndescription: Design markdown synthesizer\n---\n',
      'utf8'
    );

    // Enabled vs disabled Antigravity plugins
    const cfgDir = path.join(tempHome, '.gemini', 'config');
    fs.mkdirSync(path.join(cfgDir, 'plugins', 'stitch-utilities', 'skills', 'design-md'), {
      recursive: true
    });
    fs.mkdirSync(path.join(cfgDir, 'plugins', 'disabled-plug', 'skills', 'unused-tool'), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ plugins: { 'stitch-utilities': { enabled: true }, 'disabled-plug': { enabled: false } } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'plugins', 'stitch-utilities', 'skills', 'design-md', 'SKILL.md'),
      '---\nname: design-md\ndescription: Plugin copy\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'plugins', 'disabled-plug', 'skills', 'unused-tool', 'SKILL.md'),
      '---\nname: unused-tool\ndescription: Disabled plugin copy\n---\n',
      'utf8'
    );

    // Antigravity transcript
    const convDir = path.join(tempHome, '.gemini', 'antigravity', 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const oldIso = '2020-01-01T00:00:00Z';
    const webAccessPath = path.join(claudeSkills, 'web-access', 'SKILL.md');
    const agyLines = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        input_tokens: 28000,
        cache_read_tokens: 2000,
        tool_calls: [{ name: 'read_file', args: { Path: webAccessPath } }]
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: oldIso,
        tool_calls: [{ name: 'view_file', args: { AbsolutePath: path.join(claudeSkills, 'design-md', 'SKILL.md') } }]
      })
    ].join('\n');
    fs.writeFileSync(path.join(convDir, 'transcript.jsonl'), agyLines, 'utf8');

    // Claude Code transcript
    const claudeProj = path.join(tempHome, '.claude', 'projects', 'proj-a');
    fs.mkdirSync(claudeProj, { recursive: true });
    const claudeLines = [
      JSON.stringify({
        timestamp: nowIso,
        message: {
          content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'ns:web-access' } }]
        }
      }),
      JSON.stringify({
        timestamp: nowIso,
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: webAccessPath } }]
        }
      })
    ].join('\n');
    fs.writeFileSync(path.join(claudeProj, 'session-1.jsonl'), claudeLines, 'utf8');

    const report = await collectUsageStats({ homeDir: tempHome });
    expect(report.scannedCount).toBe(3);
    expect(report.totalConversations).toBe(2);
    expect(report.recentTurn1MedianTokens).toBe(30000);
    expect(report.topUsed[0].id).toBe('web-access');
    expect(report.topUsed[0].sessions).toBe(2);
    expect(report.topUsed[0].sources).toEqual(['antigravity', 'claude']);
    expect(report.unusedCount).toBe(1);
    expect(report.unusedByRoot.claude).toBe(1);
    // design-md is duplicated in enabled stitch-utilities, unused-tool is NOT flagged because disabled-plug is disabled
    expect(report.duplicates.map(d => d.id)).toEqual(['design-md']);

    const recentReport = await collectUsageStats({ homeDir: tempHome, days: 30 });
    expect(recentReport.topUsed.some(x => x.id === 'design-md')).toBe(false);

    const text = formatStatsReport(report, { top: 10 });
    expect(text).toContain('Used: 2 | Never used (0x): 1 | Duplicates: 1');
    expect(text).toContain('web-access');
    expect(JSON.parse(formatStatsReport(report, { json: true })).scannedCount).toBe(3);

    // Malformed logs, subagent (<15k) turns, empty directories, and days filter on Claude logs
    const subagentDir = path.join(tempHome, '.gemini', 'antigravity', 'brain', 'conv-sub', '.system_generated', 'logs');
    fs.mkdirSync(subagentDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentDir, 'transcript.jsonl'),
      [
        '{bad json',
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 3000, created_at: nowIso }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: nowIso,
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'echo SKILL.md' } },
            { name: 'read_file', args: { Path: path.join(claudeSkills, 'not-a-skill.md') } }
          ]
        })
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(claudeProj, 'session-old.jsonl'),
      [
        '{corrupt SKILL.md',
        JSON.stringify({
          timestamp: oldIso,
          message: { content: [{ type: 'text', text: 'SKILL.md' }, { type: 'tool_use', name: 'Read', input: { file_path: webAccessPath } }] }
        })
      ].join('\n'),
      'utf8'
    );

    const subReport = await collectUsageStats({
      homeDir: tempHome,
      days: 30,
      antigravityBrainDir: path.join(tempHome, '.gemini', 'antigravity', 'brain'),
      antigravityPluginsDir: path.join(tempHome, 'no-plugins-dir')
    });
    expect(subReport.topUsed).toHaveLength(1);

    // Empty home report formatting (no Turn-1 median, no duplicates, no unused)
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-stats-empty-'));
    try {
      const emptyReport = await collectUsageStats({ homeDir: emptyHome });
      const emptyText = formatStatsReport(emptyReport);
      expect(emptyText).toContain('Used: 0 | Never used (0x): 0 | Duplicates: 0');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }

    // Corrupt config.json + disabled-only plugins + transcript without created_at + duplicate in scanned roots
    const edgeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsmap-stats-edge-'));
    try {
      const cDir = path.join(edgeHome, '.claude', 'skills', 'dup-a');
      const aDir = path.join(edgeHome, '.agents', 'skills', 'dup-a');
      const gCfgDir = path.join(edgeHome, '.gemini', 'config');
      const disPlugDir = path.join(gCfgDir, 'plugins', 'only-disabled');
      const logDir = path.join(edgeHome, '.gemini', 'antigravity', 'brain', 'c-edge', '.system_generated', 'logs');
      fs.mkdirSync(cDir, { recursive: true });
      fs.mkdirSync(aDir, { recursive: true });
      fs.mkdirSync(disPlugDir, { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });

      fs.writeFileSync(path.join(cDir, 'SKILL.md'), '---\nname: dup-a\ndescription: A\n---\n', 'utf8');
      fs.writeFileSync(path.join(aDir, 'SKILL.md'), '---\nname: dup-a\ndescription: A\n---\n', 'utf8');
      fs.writeFileSync(path.join(gCfgDir, 'config.json'), '{broken json', 'utf8');
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        JSON.stringify({ tool_calls: [{ name: 'read_file', args: { path: path.join(cDir, 'SKILL.md') } }] }),
        'utf8'
      );

      const edgeReport = await collectUsageStats({ homeDir: edgeHome });
      expect(edgeReport.duplicates).toHaveLength(1);
      expect(formatStatsReport(edgeReport)).toContain('last=-');
    } finally {
      fs.rmSync(edgeHome, { recursive: true, force: true });
    }
  });
});
