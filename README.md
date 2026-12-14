<p align="center">
  <img src="assets/banner.png" alt="SkillsMap Banner" width="100%">
</p>

<p align="center">
  <strong>Skill Router for AI Agents</strong><br>
  <em>Route prompts to the right skill in under 1ms. No LLM calls. No embeddings. Pure deterministic scoring.</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-98.9%25-3178c6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Node.js-≥18-339933?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/License-MIT-yellow" alt="MIT License">
  <img src="https://img.shields.io/badge/Tests-107%2F107-brightgreen" alt="Tests">
  <img src="https://img.shields.io/badge/Coverage-96%25-28a745" alt="Coverage">
  <img src="https://img.shields.io/badge/p50-0.89ms-blueviolet" alt="Latency">
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> •
  <a href="#how-it-works">How It Works</a> •
  <a href="#cli-reference">CLI</a> •
  <a href="#sdk-usage">SDK</a> •
  <a href="#performance">Performance</a> •
  <a href="#security">Security</a>
</p>

<p align="center">
  🌐 <strong>English</strong> | <a href="README_CN.md">简体中文</a>
</p>

---

## Why SkillsMap?

Your AI agent has 200+ `SKILL.md` files. Loading every description into startup context burns 15,000–30,000+ tokens before the first message and hits platform context caps.

**v0.2 Agent-First Librarian Workflow:** Keep your top ~30 high-frequency **Hot** skills preloaded (0 ms latency), move unused/long-tail **Cold** skills behind **1 compact `skillsmap` Meta-Skill (~250 tokens)** with a domain catalog, and let your agent discover archived skills on demand via `skillsmap find`.

| | Without SkillsMap | With SkillsMap v0.2 |
|:---|:---|:---|
| **Startup context cost** | Load all 200+ skills (~18,000 tokens) | **~30 Hot skills + 1 Meta-Skill (~250 tokens)** |
| **Discovery** | Manual `skill.json` wiring | **Zero-config `scan` of local `SKILL.md` dirs** |
| **Bilingual search** | English whitespace split only | **Chinese + English tokenizer + BM25 + tag ranking** |
| **Usage analytics** | None | **Offline `stats` from Antigravity & Claude Code logs** |
| **Safe tiering** | Moving/deleting skill files | **Non-destructive `sync` (`include_only` + `.bak` restore)** |

---

## How It Works

A 4-stage pipeline filters and scores every registered skill against the user's prompt.

<details>
<summary>🔍 点击展开查看管道过滤与评分架构图 (Click to view pipeline flowchart)</summary>

```mermaid
flowchart TD
    %% Node Styles
    classDef input fill:#1f6feb,stroke:#58a6ff,stroke-width:1px,color:#fff;
    classDef process fill:#161b22,stroke:#30363d,stroke-width:1px,color:#c9d1d9;
    classDef stage fill:#21262d,stroke:#30363d,stroke-width:2px,color:#c9d1d9;
    classDef decision fill:#30363d,stroke:#8b949e,stroke-width:1px,color:#c9d1d9;
    classDef output fill:#238636,stroke:#2ea043,stroke-width:2px,color:#fff;

    Prompt(["💬 User Prompt"]):::input --> Tokenize["Tokenize Prompt"]:::process

    subgraph Pipeline ["Pipeline Filtering & Scoring Engine"]
        direction TB
        
        %% Stage 0
        Tokenize --> Stage0{"Stage 0: Domain Check"}:::decision
        Stage0 -->|Active Domain Match| Filtered["Filter Candidates (O(1) Set lookup)"]:::stage
        Stage0 -->|No Domain Match| AllCandidates["Keep All Registered Skills"]:::stage
        
        %% Stage 1
        Filtered & AllCandidates --> Stage1["Stage 1: Regex Matcher"]:::stage
        Stage1 --> KeywordGuard{"Keyword Guard Passes?"}:::decision
        
        %% Stage 2 & 3
        KeywordGuard -->|Yes| Stage2["Stage 2: Tag Overlap Score"]:::stage
        KeywordGuard -->|No| Discarded["Discard Candidate"]:::process
        Stage2 --> Stage3["Stage 3: BM25 Text Scoring"]:::stage
    end

    %% Scoring & Output
    Stage3 --> Combine["Stage 4: Combine & Clamp Weights"]:::process
    Combine --> Rank["Sort by Score + Priority Tie-Breaker"]:::process
    Rank --> BestMatch(["🎯 Best Match - Skill Path"]):::output
```

</details>


**Stage 0 — Domain Classification**  
Filter candidates by domain keywords using O(1) Set lookups. Eliminates ~80% of skills instantly.

**Stage 1 — Regex Matching**  
Deterministic pattern matching. Protected against ReDoS (lookarounds, backreferences, nested quantifiers blocked).

**Stage 2 — Tag Overlap**  
Measures prompt-to-tag coverage with sub-linear normalization: `√(intersection / |tags|)`. Favors neither sparse nor dense tag sets.

**Stage 3 — BM25 Ranking**  
Classic information retrieval scoring with incremental disk-cached index. Falls back to in-memory computation on cache miss.

**Final Score**  
`w1·regex + w2·tag + w3·bm25 + w4·priority`, clamped to [0, 1]. Tie-breaking: priority → definition order.

---

## Quick Start

```bash
# Install globally
npm install -g @skillsmap/core

# 1. Scan local SKILL.md directories (~/.claude/skills, ~/.agents/skills, etc.)
skillsmap scan

# 2. Search archived & active skills in Chinese or English
skillsmap find "cloudflare turnstile" --top 5
skillsmap find "剪辑 视频 reels" --top 5

# 3. Inspect real skill usage frequency from local transcripts
skillsmap stats --top 25

# 4. Preview Hot/Cold tiering & Meta-Skill savings (dry-run)
skillsmap sync
# Apply whitelist + Meta-Skill (auto-creates .bak backup; revert with --restore)
skillsmap sync --apply
```

```
🔍 Matching prompt: "help me rebase my git branch"
✅ Match Found: git-helper
   Path: /home/user/.skillsmap/skills/git-helper/index.js
   Total Score: 0.92 (Regex: 0.00, Tag: 0.71, BM25: 0.95)
   Routing Pathway: git-helper
⏱️  Time: 0.7ms
```

---

## CLI Reference

| Command | Description |
|:---|:---|
| `skillsmap scan [--dir <dirs...>] [--json]` | Scan local `SKILL.md` directories and build bilingual search index |
| `skillsmap find "<query>" [--top N] [--cold-only]` | Bilingual agent-first search returning compact summaries + `SKILL.md` paths |
| `skillsmap stats [--days N] [--top N] [--json]` | Offline usage frequency & Turn-1 token report from Antigravity/Claude logs |
| `skillsmap sync [--apply \| --restore] [--top-hot N]` | Preview or apply Hot/Cold `include_only` tiering and generate Meta-Skill |
| `skillsmap init` | Generate a template `skillsmap.json` with schema link |
| `skillsmap install <git-url>` | Clone and register a skill from Git |
| `skillsmap register <path>` | Register a local skill directory (symlink) |
| `skillsmap uninstall <id> [-f]` | Remove a skill (blocks if others depend on it) |
| `skillsmap list [--format json] [--domain <x>]` | List all registered skills |
| `skillsmap route "<prompt>" [--top N] [--verbose]` | Route prompt to best matching skill |
| `skillsmap validate [-c <path>]` | Check DAG cycles, entrypoints, schema |
| `skillsmap index [-r]` | Rebuild BM25 index (incremental, `-r` forces) |
| `skillsmap dashboard [-p 4500]` | Start the telemetry cockpit server |

---

## Define a Skill

Each skill is a folder with a `skill.json`:

```json
{
  "id": "deploy-aws",
  "name": "Deploy to AWS",
  "description": "Deploys containerized apps to AWS ECS or Lambda",
  "path": "./index.js",
  "tags": ["aws", "deploy", "ecs", "lambda", "cloud"],
  "domain": "cloud",
  "category": "devops",
  "priority": 0.3,
  "dependencies": ["dockerize"],
  "triggers": {
    "regex": ["^deploy.*aws$"],
    "keywords": ["aws", "deploy"],
    "keywordsMatch": "any"
  }
}
```

<details>
<summary><strong>Full field reference</strong></summary>

| Field | Type | Required | Default | Description |
|:---|:---|:---:|:---:|:---|
| `id` | `string` | ✅ | — | Unique identifier (alphanumeric, `-`, `_`) |
| `name` | `string` | ✅ | — | Human-readable label |
| `description` | `string` | ✅ | — | Text used for BM25 semantic matching |
| `path` | `string` | ✅ | — | Relative path to the entrypoint file |
| `tags` | `string[]` | ✅ | — | Keywords for tag overlap scoring |
| `domain` | `string` | | — | Domain for Stage 0 pre-filtering |
| `category` | `string` | | — | Free-form secondary classification |
| `dependencies` | `string[]` | | `[]` | Skill IDs that must run first |
| `priority` | `number` | | `0` | Score bias in [-1.0, 1.0] |
| `triggers.regex` | `string[]` | | — | Regex patterns (ReDoS-safe) |
| `triggers.keywords` | `string[]` | | — | Required trigger keywords |
| `triggers.keywordsMatch` | `"all" \| "any" \| number` | | `"any"` | How many keywords must match |

</details>

---

## Configuration

SkillsMap uses a **dual-layer configuration** system:

| Layer | Location | Purpose |
|:---|:---|:---|
| **Global** | `~/.skillsmap/skillsmap.json` | Auto-generated from installed skills |
| **Project** | `./skillsmap.json` | Optional overrides, can `extends` global |

```json
{
  "$schema": "node_modules/@skillsmap/core/skillsmap.schema.json",
  "extends": true,
  "fallbackNodeId": "general-helper",
  "domains": {
    "gamedev": ["unity", "unreal", "godot", "sprite"]
  },
  "skills": [...]
}
```

**Discovery order:** `--config` flag → `$SKILLSMAP_CONFIG_PATH` → `./skillsmap.json` → `~/.skillsmap/skillsmap.json`

---

## SDK Usage

```typescript
import { Router, Installer } from '@skillsmap/core';

// ── Routing ──────────────────────────────────────────────
const router = new Router(skills, 'fallback-id', customDomains, configPath, {
  regex: 1.0,   // weight for regex stage
  tag: 0.4,     // weight for tag overlap
  bm25: 0.5,    // weight for BM25 ranking
  priority: 0.1 // weight for priority bias
});

const result = await router.route('deploy to aws', {
  top: 3,       // return top N matches
  verbose: true, // debug output to stderr
  noCache: true  // skip disk BM25 index
});

console.log(result.match.id);      // "deploy-aws"
console.log(result.match.score);   // 0.94
console.log(result.pathway);       // ["dockerize", "deploy-aws"]
console.log(result.metrics);       // { regexScore, tagScore, bm25Score, executionTimeMs }

// ── Package Management ───────────────────────────────────
const installer = new Installer('/custom/store');

await installer.installFromGit('https://github.com/user/skill.git');
await installer.registerLocal('./my-local-skill');
await installer.uninstall('old-skill', true); // force override deps

const all = await installer.list('json');
```

---

## Performance

Benchmarked with 100 registered skills on Node 20:

| Metric | Value | Target |
|:---|:---|:---|
| **p50 latency** | `0.89ms` | < 3ms ✅ |
| **p99 latency** | `2.32ms` | < 8ms ✅ |
| **Cold start memory** | `< 15MB` | < 15MB ✅ |
| **BM25 index build (100 skills)** | `~4ms` | — |

```bash
pnpm bench    # run benchmarks yourself
```

---

## Security

| Threat | Protection |
|:---|:---|
| **Remote Code Execution** | Git URL whitelist (GitHub HTTPS/SSH only) |
| **Path Traversal** | All file ops sandboxed to `~/.skillsmap/skills/` |
| **ReDoS** | Regex triggers validated: no lookarounds, backreferences, nested quantifiers |
| **Dependency Conflicts** | `uninstall` blocks if other skills depend on target (override with `-f`) |
| **Root Directory Registration** | Cannot register `/` or the store directory itself |

---

## Project Structure

```
SkillsMap/
├── packages/
│   ├── core/                      # The published package (@skillsmap/core)
│   │   ├── src/
│   │   │   ├── scanner.ts         # Native SKILL.md frontmatter scanner & domain classifier
│   │   │   ├── finder.ts          # Bilingual CJK + English agent-first search engine
│   │   │   ├── stats.ts           # Offline Antigravity & Claude Code usage analyzer
│   │   │   ├── sync.ts            # Hot/Cold sync planner, Meta-Skill generator & safe backup
│   │   │   ├── router.ts          # 4-stage routing engine
│   │   │   ├── installer.ts       # Git/local skill installer
│   │   │   ├── registry.ts        # Registry + BM25 index builder
│   │   │   ├── config.ts          # Dual-layer config loader
│   │   │   ├── validation.ts      # Schema + DAG + regex validation
│   │   │   ├── server.ts          # Dashboard HTTP API server
│   │   │   ├── demo-skills.ts     # Built-in demo skill set
│   │   │   └── cli.ts             # Commander-based CLI entry
│   │   ├── skillsmap.schema.json  # JSON Schema for IDE autocompletion
│   │   └── tests/                 # 107 tests (unit + E2E + benchmarks)
│   └── dashboard/                 # Telemetry cockpit (Vite + React + SVG)
├── .github/workflows/ci.yml       # CI: lint, build, test, bench (Node 18 & 20)
├── eslint.config.js               # Flat ESLint config
└── CHANGELOG.md
```

---

## Contributing

```bash
git clone https://github.com/LuzLiang/SkillsMap.git
cd SkillsMap
pnpm install
pnpm test        # run tests
pnpm bench       # run benchmarks
pnpm lint        # check code style
```

PRs welcome. Please ensure:
- All tests pass (`pnpm test`)
- Coverage stays above 90% line / 85% branch
- No ESLint errors (`pnpm lint`)

---

## License

[MIT](LICENSE) · Made with 🗺️ by [LuzLiang](https://github.com/LuzLiang)
