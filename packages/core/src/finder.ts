import * as fs from 'fs';
import * as path from 'path';
import { buildBM25Index } from './registry';
import { BM25Index, FindMatch, FindResult, ScannedSkillNode } from './types';
import { CJK_STOPWORDS, getStoreDir, tokenize } from './utils';

const CJK_CHUNK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]{2,}/g;

/**
 * Loads the set of hot-tier skill IDs from tier-state.json if available.
 */
export async function loadHotSkillIds(storeDir?: string): Promise<Set<string>> {
  const targetDir = storeDir ? path.resolve(storeDir) : getStoreDir();
  const tierPath = path.join(targetDir, 'tier-state.json');
  try {
    const raw = await fs.promises.readFile(tierPath, 'utf8');
    const parsed = JSON.parse(raw) as { hotIds?: string[] };
    return new Set(Array.isArray(parsed.hotIds) ? parsed.hotIds : []);
  } catch {
    return new Set();
  }
}

/**
 * Collapses whitespace and trims a description into a compact single-line summary.
 */
function makeCompactSummary(description: string, maxLen: number = 140): string {
  const flat = (description || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 3)}...`;
}

/**
 * Searches indexed skills with bilingual CJK + English matching and returns compact agent-ready results.
 */
export function findSkills(
  query: string,
  skills: ScannedSkillNode[],
  options: {
    top?: number;
    domain?: string;
    coldOnly?: boolean;
    hotSet?: Set<string>;
    bm25Index?: BM25Index;
  } = {}
): FindResult {
  const startTime = Date.now();
  const top = Math.max(1, options.top || 5);
  const hotSet = options.hotSet || new Set<string>();
  const availableDomains = Array.from(
    new Set(skills.map(s => s.domain).filter((d): d is string => Boolean(d)))
  ).sort();

  const qTrimmed = (query || '').trim();
  const qLower = qTrimmed.toLowerCase();
  const qTokens = Array.from(new Set(tokenize(qTrimmed)));
  const cjkChunks = (qLower.match(CJK_CHUNK_RE) || []).filter(chunk => !CJK_STOPWORDS.has(chunk));

  if (!qLower || (qTokens.length === 0 && cjkChunks.length === 0) || skills.length === 0) {
    return {
      query,
      totalIndexed: skills.length,
      executionTimeMs: Date.now() - startTime,
      matches: [],
      availableDomains
    };
  }

  let candidates = skills;
  if (options.domain) {
    const targetDomain = options.domain.toLowerCase();
    candidates = candidates.filter(s => (s.domain || '').toLowerCase() === targetDomain);
  }
  if (options.coldOnly) {
    candidates = candidates.filter(s => !hotSet.has(s.id));
  }

  const index =
    options.bm25Index && options.bm25Index.docCount === skills.length
      ? options.bm25Index
      : buildBM25Index(skills);

  const N = index.docCount;
  const avgdl = index.avgDocLength;
  const k1 = 1.2;
  const b = 0.75;

  const tokenStats = qTokens.map(tok => {
    const termDocs = index.terms[tok] || {};
    const df = Object.keys(termDocs).length;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    return { tok, termDocs, idf };
  });
  const maxBM25 = tokenStats.reduce((sum, item) => sum + item.idf * (k1 + 1), 0);

  const scored: { skill: ScannedSkillNode; score: number; tier: 'hot' | 'cold' }[] = [];

  for (const s of candidates) {
    const idLower = s.id.toLowerCase();
    const nameLower = (s.name || '').toLowerCase();
    const descLower = (s.description || '').toLowerCase();

    let nameMatchScore = 0;
    if (idLower === qLower || nameLower === qLower) {
      nameMatchScore = 1.0;
    } else if (qLower.length >= 2 && (idLower.includes(qLower) || nameLower.includes(qLower))) {
      nameMatchScore = 0.65;
    }

    const metaTokens = new Set(tokenize([s.id, s.name, ...(s.tags || [])].join(' ')));
    let tagHits = 0;
    for (const tok of qTokens) {
      if (metaTokens.has(tok)) tagHits++;
    }
    const tagScore = qTokens.length > 0 ? tagHits / qTokens.length : 0;

    let rawBM25 = 0;
    if (N > 0 && maxBM25 > 0) {
      const docLen = index.docLengths[s.id] || 0;
      const dlRatio = avgdl > 0 ? docLen / avgdl : 0;
      for (const { termDocs, idf } of tokenStats) {
        const tf = termDocs[s.id];
        if (tf) {
          rawBM25 += (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * dlRatio));
        }
      }
    }
    const bm25Score = maxBM25 > 0 ? rawBM25 / maxBM25 : 0;

    let cjkBoost = 0;
    if (cjkChunks.length > 0) {
      const haystack = `${nameLower} ${descLower}`;
      const matchedChunks = cjkChunks.filter(c => haystack.includes(c)).length;
      if (matchedChunks > 0) {
        cjkBoost = Math.min(0.35, 0.25 + (matchedChunks - 1) * 0.1);
      }
    }

    const totalScore = Math.min(1.0, nameMatchScore + 0.45 * tagScore + 0.65 * bm25Score + cjkBoost);
    if (totalScore > 0) {
      const tier: 'hot' | 'cold' = hotSet.has(s.id) ? 'hot' : s.tier || 'cold';
      scored.push({ skill: s, score: totalScore, tier });
    }
  }

  scored.sort((a, bItem) => {
    if (Math.abs(a.score - bItem.score) > 1e-9) {
      return bItem.score - a.score;
    }
    return a.skill.id.localeCompare(bItem.skill.id);
  });

  const matches: FindMatch[] = scored.slice(0, top).map(({ skill, score, tier }) => ({
    id: skill.id,
    name: skill.name,
    domain: skill.domain || 'general',
    tier,
    score: Number(score.toFixed(3)),
    path: skill.path,
    summary: makeCompactSummary(skill.description)
  }));

  return {
    query,
    totalIndexed: skills.length,
    executionTimeMs: Date.now() - startTime,
    matches,
    availableDomains
  };
}

/**
 * Formats FindResult into ultra-compact text (<1 KB for typical Top 5) or JSON.
 */
export function formatFindResult(result: FindResult, format: 'text' | 'json' = 'text'): string {
  if (format === 'json') {
    return JSON.stringify(result, null, 2);
  }

  if (result.matches.length === 0) {
    const domainsHint =
      result.availableDomains.length > 0
        ? ` Available domains: ${result.availableDomains.join(', ')}`
        : '';
    return `SkillsMap: 0 matches for "${result.query}" (${result.totalIndexed} indexed, ${result.executionTimeMs}ms).${domainsHint}`;
  }

  const lines: string[] = [
    `SkillsMap: ${result.matches.length} match(es) for "${result.query}" (${result.totalIndexed} indexed, ${result.executionTimeMs}ms)`
  ];

  result.matches.forEach((m, idx) => {
    lines.push(`${idx + 1}. ${m.id} [${m.tier} | ${m.domain} | score ${m.score.toFixed(2)}]`);
    lines.push(`   Path: ${m.path}`);
    lines.push(`   Info: ${m.summary}`);
  });

  return lines.join('\n');
}
