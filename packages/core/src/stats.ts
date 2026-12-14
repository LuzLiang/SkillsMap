import * as fs from 'fs';
import * as path from 'path';
import { scanLocalSkills } from './scanner';
import {
  DuplicateSkillEntry,
  ScanResult,
  SkillUsageEntry,
  UsageStatsReport
} from './types';
import { getHomeDir } from './utils';

interface UsageAccumulator {
  sessions: Set<string>;
  reads: number;
  lastUsed: string;
  sources: Set<string>;
}

function normalizePathKey(rawPath: string): string {
  return rawPath.replace(/^["']|["']$/g, '').replace(/\\+/g, '/').toLowerCase();
}

function extractFolderKey(cleanNormPath: string): string {
  const parts = cleanNormPath.split('/').filter(Boolean);
  if (parts.length < 2) return cleanNormPath;
  let folder = parts[parts.length - 2];
  if (folder === 'skills' && parts.length >= 3) {
    folder = parts[parts.length - 3];
  }
  return folder;
}

function recordUsageHit(
  byPath: Map<string, UsageAccumulator>,
  byName: Map<string, UsageAccumulator>,
  sessionId: string,
  source: string,
  timestamp: string,
  skillPath?: string,
  explicitName?: string
): void {
  const addHit = (map: Map<string, UsageAccumulator>, key: string) => {
    if (!key) return;
    let acc = map.get(key);
    if (!acc) {
      acc = { sessions: new Set(), reads: 0, lastUsed: '', sources: new Set() };
      map.set(key, acc);
    }
    acc.sessions.add(sessionId);
    acc.reads += 1;
    acc.sources.add(source);
    if (timestamp && timestamp > acc.lastUsed) {
      acc.lastUsed = timestamp;
    }
  };

  if (skillPath) {
    const norm = normalizePathKey(skillPath);
    addHit(byPath, norm);
    addHit(byName, extractFolderKey(norm));
  }
  if (explicitName) {
    const cleanName = explicitName.split(':').pop()?.trim().toLowerCase() || '';
    addHit(byName, cleanName);
  }
}

async function walkJsonlFiles(dir: string, depth: number = 0, out: string[] = []): Promise<string[]> {
  if (depth > 2 || !fs.existsSync(dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(full, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

async function scanAntigravityTranscripts(
  brainDir: string,
  cutoffIso: string,
  byPath: Map<string, UsageAccumulator>,
  byName: Map<string, UsageAccumulator>
): Promise<{ conversations: number; mainTurn1: Array<{ date: string; tokens: number }> }> {
  const mainTurn1: Array<{ date: string; tokens: number }> = [];
  let conversations = 0;

  if (!fs.existsSync(brainDir)) {
    return { conversations, mainTurn1 };
  }

  let convDirs: fs.Dirent[];
  try {
    convDirs = await fs.promises.readdir(brainDir, { withFileTypes: true });
  } catch {
    return { conversations, mainTurn1 };
  }

  for (const dir of convDirs) {
    if (!dir.isDirectory()) continue;
    const transcriptPath = path.join(brainDir, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;

    conversations++;
    let content: string;
    try {
      content = await fs.promises.readFile(transcriptPath, 'utf8');
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    let gotFirstTurn = false;

    for (const line of lines) {
      if (!line) continue;
      if (!gotFirstTurn && line.includes('PLANNER_RESPONSE')) {
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            input_tokens?: number;
            cache_read_tokens?: number;
            created_at?: string;
          };
          if (obj.type === 'PLANNER_RESPONSE' && typeof obj.input_tokens === 'number') {
            gotFirstTurn = true;
            const totalTokens = obj.input_tokens + (obj.cache_read_tokens || 0);
            if (totalTokens >= 15000) {
              mainTurn1.push({ date: obj.created_at || '', tokens: totalTokens });
            }
          }
        } catch {
          // ignore malformed transcript line
        }
      }

      if (!/skill\.md/i.test(line)) continue;
      let obj: {
        created_at?: string;
        tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
      };
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = obj.created_at || '';
      if (cutoffIso && ts && ts < cutoffIso) continue;
      if (!Array.isArray(obj.tool_calls)) continue;

      for (const tc of obj.tool_calls) {
        if (tc.name !== 'read_file' && tc.name !== 'view_file') continue;
        const args = tc.args || {};
        const rawPath = args.Path ?? args.AbsolutePath ?? args.path;
        if (typeof rawPath !== 'string') continue;
        const cleanP = normalizePathKey(rawPath);
        if (!/\/skill\.md$/i.test(cleanP)) continue;
        recordUsageHit(byPath, byName, `agy:${dir.name}`, 'antigravity', ts, cleanP);
      }
    }
  }

  return { conversations, mainTurn1 };
}

async function scanClaudeTranscripts(
  claudeProjectsDir: string,
  cutoffIso: string,
  byPath: Map<string, UsageAccumulator>,
  byName: Map<string, UsageAccumulator>
): Promise<number> {
  const files = await walkJsonlFiles(claudeProjectsDir);
  let sessions = 0;

  for (const file of files) {
    sessions++;
    let content: string;
    try {
      content = await fs.promises.readFile(file, 'utf8');
    } catch {
      continue;
    }

    const sessionId = `claude:${path.basename(file, '.jsonl')}`;
    for (const line of content.split(/\r?\n/)) {
      if (!line || (!/skill\.md/i.test(line) && !line.includes('"Skill"'))) continue;
      let obj: {
        timestamp?: string;
        created_at?: string;
        message?: { content?: unknown };
      };
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = obj.timestamp || obj.created_at || '';
      if (cutoffIso && ts && ts < cutoffIso) continue;

      const blocks = obj.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        const b = block as { type?: string; name?: string; input?: Record<string, unknown> };
        if (b.type !== 'tool_use') continue;
        if (b.name === 'Read' && typeof b.input?.file_path === 'string') {
          const cleanP = normalizePathKey(b.input.file_path);
          if (/\/skill\.md$/i.test(cleanP)) {
            recordUsageHit(byPath, byName, sessionId, 'claude', ts, cleanP);
          }
        } else if (b.name === 'Skill' && typeof b.input?.skill === 'string') {
          recordUsageHit(byPath, byName, sessionId, 'claude', ts, undefined, b.input.skill);
        }
      }
    }
  }

  return sessions;
}

async function detectEnabledPluginDuplicates(
  homeDir: string,
  scanned: ScanResult,
  pluginsDirOverride?: string
): Promise<DuplicateSkillEntry[]> {
  const duplicatesMap = new Map<string, DuplicateSkillEntry>();
  for (const dup of scanned.duplicates) {
    duplicatesMap.set(dup.id, {
      id: dup.id,
      primaryPath: dup.primaryPath,
      duplicatePaths: [...dup.duplicatePaths]
    });
  }

  const pluginsDir = pluginsDirOverride || path.join(homeDir, '.gemini', 'config', 'plugins');
  if (!fs.existsSync(pluginsDir)) {
    return Array.from(duplicatesMap.values());
  }

  const disabledPlugins = new Set<string>();
  const configPath = path.join(homeDir, '.gemini', 'config', 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(configPath, 'utf8')) as {
        plugins?: Record<string, { enabled?: boolean }>;
      };
      if (parsed.plugins && typeof parsed.plugins === 'object') {
        for (const [pluginName, state] of Object.entries(parsed.plugins)) {
          if (state && state.enabled === false) {
            disabledPlugins.add(pluginName);
          }
        }
      }
    } catch {
      // ignore invalid config.json
    }
  }

  let pluginDirs: fs.Dirent[];
  try {
    pluginDirs = await fs.promises.readdir(pluginsDir, { withFileTypes: true });
  } catch {
    return Array.from(duplicatesMap.values());
  }

  const enabledRoots: string[] = [];
  for (const d of pluginDirs) {
    if (!d.isDirectory()) continue;
    if (disabledPlugins.has(d.name)) continue;
    enabledRoots.push(path.join(pluginsDir, d.name));
  }

  if (enabledRoots.length === 0) {
    return Array.from(duplicatesMap.values());
  }

  const pluginScan = await scanLocalSkills({ dirs: enabledRoots, includeSelf: true });
  const scannedById = new Map(scanned.skills.map(s => [s.id, s]));

  for (const pSkill of pluginScan.skills) {
    const match = scannedById.get(pSkill.id);
    if (!match) continue;
    const entry = duplicatesMap.get(pSkill.id) || {
      id: pSkill.id,
      primaryPath: match.path,
      duplicatePaths: []
    };
    if (!entry.duplicatePaths.includes(pSkill.path)) {
      entry.duplicatePaths.push(pSkill.path);
    }
    duplicatesMap.set(pSkill.id, entry);
  }

  return Array.from(duplicatesMap.values());
}

/**
 * Collects offline skill usage frequency and recent Turn-1 prompt token baselines
 * from local Antigravity and Claude Code transcript logs.
 */
export async function collectUsageStats(options: {
  homeDir?: string;
  days?: number;
  scanned?: ScanResult;
  antigravityBrainDir?: string;
  claudeProjectsDir?: string;
  antigravityPluginsDir?: string;
} = {}): Promise<UsageStatsReport> {
  const homeDir = options.homeDir || getHomeDir();
  const scanned = options.scanned || (await scanLocalSkills({ homeDir }));
  const brainDir =
    options.antigravityBrainDir || path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const claudeDir =
    options.claudeProjectsDir || path.join(homeDir, '.claude', 'projects');

  const cutoffIso =
    options.days && options.days > 0
      ? new Date(Date.now() - options.days * 86400_000).toISOString()
      : '';

  const byPath = new Map<string, UsageAccumulator>();
  const byName = new Map<string, UsageAccumulator>();

  const agy = await scanAntigravityTranscripts(brainDir, cutoffIso, byPath, byName);
  const claudeSessions = await scanClaudeTranscripts(claudeDir, cutoffIso, byPath, byName);

  const duplicates = await detectEnabledPluginDuplicates(
    homeDir,
    scanned,
    options.antigravityPluginsDir
  );

  const entries: SkillUsageEntry[] = scanned.skills.map(s => {
    const pathAcc = byPath.get(normalizePathKey(s.path));
    const idAcc = byName.get(s.id.toLowerCase());
    const folderAcc = s.folderName ? byName.get(s.folderName.toLowerCase()) : undefined;

    const sessions = new Set<string>();
    const sources = new Set<string>();
    let reads = 0;
    let lastUsed = '';

    for (const acc of [pathAcc, idAcc, folderAcc]) {
      if (!acc) continue;
      for (const sid of acc.sessions) sessions.add(sid);
      for (const src of acc.sources) sources.add(src);
      reads = Math.max(reads, acc.reads);
      if (acc.lastUsed > lastUsed) lastUsed = acc.lastUsed;
    }

    return {
      id: s.id,
      name: s.name,
      domain: s.domain || 'general',
      path: s.path,
      sourceRoot: s.sourceRoot || 'local',
      sessions: sessions.size,
      reads: Math.max(reads, sessions.size),
      lastUsed,
      sources: Array.from(sources).sort(),
      estimatedTokens: s.estimatedTokens || 80
    };
  });

  const used = entries
    .filter(e => e.sessions > 0)
    .sort(
      (a, b) =>
        b.sessions - a.sessions ||
        b.reads - a.reads ||
        b.lastUsed.localeCompare(a.lastUsed) ||
        a.id.localeCompare(b.id)
    );

  const unused = entries
    .filter(e => e.sessions === 0)
    .sort((a, b) => a.id.localeCompare(b.id));

  const unusedByRoot: Record<string, number> = {};
  for (const item of unused) {
    unusedByRoot[item.sourceRoot] = (unusedByRoot[item.sourceRoot] || 0) + 1;
  }

  const sortedTurns = agy.mainTurn1
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 20)
    .map(x => x.tokens)
    .sort((a, b) => a - b);

  const recentTurn1MedianTokens =
    sortedTurns.length > 0 ? sortedTurns[Math.floor(sortedTurns.length / 2)] : null;
  const recentTurn1AvgTokens =
    sortedTurns.length > 0
      ? Math.round(sortedTurns.reduce((sum, n) => sum + n, 0) / sortedTurns.length)
      : null;

  return {
    generatedAt: new Date().toISOString(),
    scannedCount: scanned.skills.length,
    usedCount: used.length,
    unusedCount: unused.length,
    totalConversations: agy.conversations + claudeSessions,
    recentTurn1MedianTokens,
    recentTurn1AvgTokens,
    topUsed: used,
    unusedByRoot,
    unusedSkills: unused,
    duplicates
  };
}

/**
 * Formats UsageStatsReport into plain text or JSON.
 */
export function formatStatsReport(
  report: UsageStatsReport,
  options: { top?: number; json?: boolean } = {}
): string {
  if (options.json) {
    return JSON.stringify(report, null, 2);
  }

  const topN = Math.max(1, options.top || 25);
  const lines: string[] = [
    `SkillsMap Usage Stats (scanned ${report.scannedCount} skills across ${report.totalConversations} sessions)`,
    `Used: ${report.usedCount} | Never used (0x): ${report.unusedCount} | Duplicates: ${report.duplicates.length}`
  ];

  if (report.recentTurn1MedianTokens !== null) {
    lines.push(
      `Recent Turn-1 Main Context: median ${report.recentTurn1MedianTokens} tokens (avg ${report.recentTurn1AvgTokens})`
    );
  }

  lines.push('');
  lines.push(`Top Used Skills (showing ${Math.min(topN, report.topUsed.length)} of ${report.usedCount}):`);
  for (const item of report.topUsed.slice(0, topN)) {
    const last = item.lastUsed ? item.lastUsed.slice(0, 10) : '-';
    lines.push(
      `  ${item.id.padEnd(30)} | sessions=${String(item.sessions).padStart(3)} | reads=${String(item.reads).padStart(3)} | last=${last} | ${item.sourceRoot}`
    );
  }

  if (Object.keys(report.unusedByRoot).length > 0) {
    lines.push('');
    lines.push('Unused (0x) Breakdown:');
    for (const [root, cnt] of Object.entries(report.unusedByRoot)) {
      lines.push(`  - ${root}: ${cnt}`);
    }
  }

  if (report.duplicates.length > 0) {
    lines.push('');
    lines.push(`Duplicate Skills (${report.duplicates.length}): ${report.duplicates.map(d => d.id).join(', ')}`);
  }

  return lines.join('\n');
}
