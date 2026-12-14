import * as fs from 'fs';
import * as path from 'path';
import { saveScanCatalog, scanLocalSkills } from './scanner';
import { collectUsageStats } from './stats';
import { SkillUsageEntry, SkillsMapError, SyncPlan } from './types';
import { ensureStoreInitializedAsync, getHomeDir, getStoreDir } from './utils';

function normalizeFsPath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function buildColdCatalogSummary(coldSkills: SkillUsageEntry[], maxChars: number = 680): string {
  const byDomain = new Map<string, SkillUsageEntry[]>();
  for (const s of coldSkills) {
    const d = s.domain || 'general';
    const arr = byDomain.get(d) || [];
    arr.push(s);
    byDomain.set(d, arr);
  }

  const domainGroups = Array.from(byDomain.entries()).sort((a, b) => b[1].length - a[1].length);
  const parts: string[] = [];
  let usedLen = 0;

  for (const [domain, items] of domainGroups) {
    const sampleIds = items
      .slice(0, 4)
      .map(i => i.id)
      .join(', ');
    const chunk = `${domain}(${items.length}: ${sampleIds})`;
    if (usedLen + chunk.length + 2 > maxChars && parts.length > 0) {
      parts.push(`+${domainGroups.length - parts.length} more domains`);
      break;
    }
    parts.push(chunk);
    usedLen += chunk.length + 2;
  }

  return parts.join('; ');
}

/**
 * Generates the compact Meta-Skill SKILL.md that acts as the AI agent's librarian index.
 */
export function generateMetaSkillMarkdown(coldSkills: SkillUsageEntry[], hotCount: number): string {
  const catalog = buildColdCatalogSummary(coldSkills);
  const rawDesc =
    `Find and load ${coldSkills.length} archived local skills on demand (${hotCount} hot skills remain preloaded). ` +
    `ALWAYS query skillsmap find before DIY when tasks touch: ${catalog}.`;
  const description = rawDesc.replace(/"/g, "'").replace(/\s+/g, ' ').trim();

  return `---
name: skillsmap
description: "${description}"
---

# SkillsMap — Local Skill Librarian

${hotCount} high-frequency skills stay preloaded in your context. **${coldSkills.length} archived skills** are indexed locally by SkillsMap and kept out of startup context to save tokens.

## When to Use

Check SkillsMap **before** improvising whenever a user request involves a specialized domain, framework, media workflow, hardware board, or format not covered by your currently loaded skills.

## How to Search and Load a Skill

1. Run a fast bilingual search with concise keywords (Chinese or English):
   \`\`\`bash
   skillsmap find "<keywords>" --top 5
   \`\`\`
2. Pick the best match from the returned list and read its full \`SKILL.md\` with \`read_file\`.
3. Follow that skill's instructions directly.

## Maintenance Commands (When User Asks)

- Show real usage frequency & zero-use report: \`skillsmap stats\`
- Preview hot/cold tier rebalancing: \`skillsmap sync\`
- Apply updated hot/cold whitelist & refresh this index: \`skillsmap sync --apply\`
`;
}

/**
 * Builds a non-destructive Hot/Cold sync plan using real transcript usage frequency.
 */
export async function buildSyncPlan(options: {
  homeDir?: string;
  storeDir?: string;
  topHot?: number;
  minSessions?: number;
  extraHot?: string[];
  dirs?: string[];
  metaSkillDir?: string;
  antigravitySkillsJsonPath?: string;
} = {}): Promise<SyncPlan> {
  const homeDir = options.homeDir || getHomeDir();
  const topHot = Math.max(1, options.topHot ?? 30);
  const minSessions = Math.max(1, options.minSessions ?? 1);
  const extraHotSet = new Set((options.extraHot || []).map(x => x.toLowerCase()));

  const scanned = await scanLocalSkills({ dirs: options.dirs, homeDir });
  const report = await collectUsageStats({ homeDir, scanned });

  const allEntries: SkillUsageEntry[] = [...report.topUsed, ...report.unusedSkills];
  const entryById = new Map(allEntries.map(e => [e.id.toLowerCase(), e]));
  const scannedById = new Map(scanned.skills.map(s => [s.id.toLowerCase(), s]));

  const pluginDupIds = new Set<string>();
  const pluginsMarker = '/.gemini/config/plugins/';
  for (const dup of report.duplicates) {
    if (dup.duplicatePaths.some(p => p.replace(/\\+/g, '/').toLowerCase().includes(pluginsMarker))) {
      pluginDupIds.add(dup.id.toLowerCase());
    }
  }

  const hotIds = new Set<string>();
  const hotSkills: SkillUsageEntry[] = [];

  for (const idLower of extraHotSet) {
    const entry = entryById.get(idLower);
    if (entry && !hotIds.has(entry.id)) {
      hotIds.add(entry.id);
      hotSkills.push(entry);
    }
  }

  for (const entry of report.topUsed) {
    if (hotSkills.length >= topHot) break;
    if (entry.sessions < minSessions) continue;
    if (hotIds.has(entry.id)) continue;
    if (pluginDupIds.has(entry.id.toLowerCase())) continue;
    hotIds.add(entry.id);
    hotSkills.push(entry);
  }

  const coldSkills = allEntries.filter(e => !hotIds.has(e.id));

  const claudeDirNorm = normalizeFsPath(path.join(homeDir, '.claude', 'skills'));
  const claudeIncludeSet = new Set<string>();
  for (const h of hotSkills) {
    const node = scannedById.get(h.id.toLowerCase());
    const itemPathNorm = normalizeFsPath(h.path);
    if (h.sourceRoot === 'claude' || itemPathNorm.startsWith(`${claudeDirNorm}/`)) {
      const folderName = node?.folderName || path.basename(path.dirname(h.path));
      if (folderName) claudeIncludeSet.add(folderName);
    }
  }

  const metaSkillDir = options.metaSkillDir || path.join(homeDir, '.agents', 'skills', 'skillsmap');
  const metaSkillPath = path.join(metaSkillDir, 'SKILL.md');
  const metaSkillContent = generateMetaSkillMarkdown(coldSkills, hotSkills.length);
  const metaSkillDescMatch = metaSkillContent.match(/description:\s*"([^"]*)"/);
  const metaSkillDescLen = metaSkillDescMatch ? metaSkillDescMatch[1].length : 250;
  const metaSkillTokens = Math.ceil(('skillsmap'.length + metaSkillPath.length + metaSkillDescLen + 12) / 3.5);

  const currentSkillTokens = allEntries.reduce((sum, e) => sum + e.estimatedTokens, 0);
  const hotTokens = hotSkills.reduce((sum, e) => sum + e.estimatedTokens, 0);
  const autoLoadedColdTokens = coldSkills
    .filter(c => c.sourceRoot !== 'claude' && c.sourceRoot !== 'archive')
    .reduce((sum, c) => sum + c.estimatedTokens, 0);
  const projectedSkillTokens = hotTokens + autoLoadedColdTokens + metaSkillTokens;
  const savedTokens = Math.max(0, currentSkillTokens - projectedSkillTokens);

  const antigravitySkillsJsonPath =
    options.antigravitySkillsJsonPath || path.join(homeDir, '.gemini', 'config', 'skills.json');

  return {
    hotSkills,
    coldSkills,
    duplicateExcludes: Array.from(pluginDupIds).sort(),
    claudeIncludeOnly: Array.from(claudeIncludeSet).sort(),
    metaSkillPath,
    metaSkillContent,
    metaSkillTokens,
    currentSkillTokens,
    projectedSkillTokens,
    savedTokens,
    antigravitySkillsJsonPath,
    applied: false
  };
}

/**
 * Applies a SyncPlan: saves tier-state & catalog, writes the skillsmap Meta-Skill,
 * and safely updates Antigravity's skills.json include_only list with an automatic .bak backup.
 */
export async function applySyncPlan(
  plan: SyncPlan,
  options: { storeDir?: string; homeDir?: string; dirs?: string[] } = {}
): Promise<SyncPlan> {
  const targetStoreDir = options.storeDir ? path.resolve(options.storeDir) : getStoreDir();
  const homeDir = options.homeDir || getHomeDir();
  await ensureStoreInitializedAsync(targetStoreDir);

  const scanRes = await scanLocalSkills({ dirs: options.dirs, homeDir });
  const hotSet = new Set(plan.hotSkills.map(h => h.id));
  for (const s of scanRes.skills) {
    s.tier = hotSet.has(s.id) ? 'hot' : 'cold';
  }
  await saveScanCatalog(scanRes, targetStoreDir);

  const tierStatePath = path.join(targetStoreDir, 'tier-state.json');
  await fs.promises.writeFile(
    tierStatePath,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        hotIds: plan.hotSkills.map(h => h.id),
        coldIds: plan.coldSkills.map(c => c.id)
      },
      null,
      2
    ),
    'utf8'
  );

  await fs.promises.mkdir(path.dirname(plan.metaSkillPath), { recursive: true });
  await fs.promises.writeFile(plan.metaSkillPath, plan.metaSkillContent, 'utf8');

  let backupPath: string | undefined;
  const skillsJsonPath = plan.antigravitySkillsJsonPath;
  const claudeDirNorm = normalizeFsPath(path.join(homeDir, '.claude', 'skills'));

  let configObj: { inherits?: unknown[]; entries?: Array<{ path: string; include_only?: string[]; exclude?: string[] }> } = {
    entries: []
  };

  if (fs.existsSync(skillsJsonPath)) {
    const raw = await fs.promises.readFile(skillsJsonPath, 'utf8');
    backupPath = `${skillsJsonPath}.bak`;
    if (!fs.existsSync(backupPath)) {
      await fs.promises.writeFile(backupPath, raw, 'utf8');
    }
    configObj = JSON.parse(raw);
  }

  if (!Array.isArray(configObj.entries)) {
    configObj.entries = [];
  }

  for (const entry of configObj.entries) {
    if (!entry || typeof entry.path !== 'string') continue;
    if (normalizeFsPath(entry.path) === claudeDirNorm) {
      entry.include_only = [...plan.claudeIncludeOnly];
    }
  }

  await fs.promises.mkdir(path.dirname(skillsJsonPath), { recursive: true });
  await fs.promises.writeFile(skillsJsonPath, JSON.stringify(configObj, null, 2), 'utf8');

  return {
    ...plan,
    applied: true,
    backupPath
  };
}

/**
 * Restores Antigravity's skills.json from its pre-sync .bak backup.
 */
export async function restoreAntigravitySkillsConfig(
  antigravitySkillsJsonPath?: string
): Promise<{ restored: boolean; path: string; backupPath: string }> {
  const targetPath =
    antigravitySkillsJsonPath || path.join(getHomeDir(), '.gemini', 'config', 'skills.json');
  const backupPath = `${targetPath}.bak`;

  if (!fs.existsSync(backupPath)) {
    throw new SkillsMapError(`Backup file not found: ${backupPath}`, 11);
  }

  const backupContent = await fs.promises.readFile(backupPath, 'utf8');
  await fs.promises.writeFile(targetPath, backupContent, 'utf8');
  return { restored: true, path: targetPath, backupPath };
}

/**
 * Formats SyncPlan into a clear dry-run preview or applied summary.
 */
export function formatSyncPlan(plan: SyncPlan): string {
  const coldByDomain = new Map<string, number>();
  for (const c of plan.coldSkills) {
    const d = c.domain || 'general';
    coldByDomain.set(d, (coldByDomain.get(d) || 0) + 1);
  }
  const domainSummary = Array.from(coldByDomain.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([d, count]) => `${d}(${count})`)
    .join(', ');

  const pct =
    plan.currentSkillTokens > 0
      ? Math.round((plan.savedTokens / plan.currentSkillTokens) * 100)
      : 0;

  const lines: string[] = [
    `SkillsMap Sync ${plan.applied ? '[APPLIED]' : '[DRY-RUN PREVIEW]'}`,
    `Hot Tier (always loaded): ${plan.hotSkills.length} skills | Cold Tier (on-demand via Meta-Skill): ${plan.coldSkills.length} skills`,
    `Est. Skill Token Cost: ~${plan.currentSkillTokens} -> ~${plan.projectedSkillTokens} tokens (saves ~${plan.savedTokens} tokens, -${pct}%)`,
    `Claude whitelist (${plan.claudeIncludeOnly.length} in include_only): ${plan.claudeIncludeOnly.join(', ')}`,
    `Cold Domains: ${domainSummary}`,
    `Meta-Skill Target: ${plan.metaSkillPath} (~${plan.metaSkillTokens} tokens)`,
    `Antigravity Config: ${plan.antigravitySkillsJsonPath}`
  ];

  if (plan.duplicateExcludes.length > 0) {
    lines.push(
      `Skipped from Hot (already loaded by enabled plugins): ${plan.duplicateExcludes.join(', ')}`
    );
  }

  const unmanagedCold = plan.coldSkills.filter(
    c => c.sourceRoot !== 'claude' && c.sourceRoot !== 'archive'
  );
  if (unmanagedCold.length > 0) {
    lines.push(
      `Note: ${unmanagedCold.length} cold skill(s) outside ~/.claude/skills stay auto-discovered unless moved to ~/.skillsmap/archive.`
    );
  }

  if (plan.applied) {
    lines.push(
      plan.backupPath
        ? `Backup saved at: ${plan.backupPath} (revert anytime with: skillsmap sync --restore)`
        : 'Sync applied cleanly.'
    );
  } else {
    lines.push('No files modified. Run `skillsmap sync --apply` to apply.');
  }

  return lines.join('\n');
}
