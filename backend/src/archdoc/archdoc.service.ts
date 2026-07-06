import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../shared/database.service';
import { VectorstoreService } from '../shared/vectorstore.service';
import { LlmService } from '../shared/llm.service';

export interface ArchDocResult {
  repoId: string;
  repoName: string;
  summary: string;
  architectureDiagram: string; // Mermaid TD diagram (LLM-generated)
  markdown: string;
}

@Injectable()
export class ArchDocService {
  private readonly logger = new Logger(ArchDocService.name);

  constructor(
    private config: ConfigService,
    private db: DatabaseService,
    private vectorstore: VectorstoreService,
    private llm: LlmService,
  ) {}

  async generate(repoId: string): Promise<ArchDocResult> {
    const repo = this.db
      .getDb()
      .prepare(`SELECT * FROM repos WHERE id=?`)
      .get(repoId) as any;
    if (!repo) throw new NotFoundException(`Repo ${repoId} not found`);

    // Fetch all chunks from vectorstore
    const allData = await this.vectorstore.getAll(repoId);
    const chunks = allData
      ? allData.ids.map((id, i) => ({
          id,
          content: allData.documents[i],
          meta: allData.metadatas[i],
        }))
      : [];

    // Full file reconstruction: sort chunks by startLine and concatenate
    const fileChunks = new Map<
      string,
      { content: string; startLine: number }[]
    >();
    for (const c of chunks) {
      if (!fileChunks.has(c.meta.filePath)) fileChunks.set(c.meta.filePath, []);
      fileChunks.get(c.meta.filePath)!.push({
        content: c.content,
        startLine: c.meta.startLine ?? 0,
      });
    }
    const fileMap = new Map<string, string>();
    for (const [filePath, parts] of fileChunks) {
      const ordered = parts.sort((a, b) => a.startLine - b.startLine);
      fileMap.set(filePath, ordered.map((p) => p.content).join('\n'));
    }

    // 1. LLM summary — enterprise-grade multi-section
    const t0 = Date.now();
    const summary = await this.generateSummary(repo.name, fileMap);
    this.logger.log(
      `Summary generated in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );

    // 2. LLM architecture diagram (detailed)
    const t1 = Date.now();
    const architectureDiagram = await this.generateArchitectureDiagram(
      repo.name,
      fileMap,
    );
    this.logger.log(
      `Diagram generated in ${((Date.now() - t1) / 1000).toFixed(1)}s`,
    );

    // 3. Assemble Markdown
    const markdown = this.assembleMarkdown(
      repo.name,
      summary,
      architectureDiagram,
    );

    const result: ArchDocResult = {
      repoId,
      repoName: repo.name,
      summary,
      architectureDiagram,
      markdown,
    };

    // Persist versioned arch doc
    const lastVersion = this.db
      .getDb()
      .prepare(
        `SELECT COALESCE(MAX(version), 0) AS v FROM arch_docs WHERE repo_id = ?`,
      )
      .get(repoId) as any;
    const nextVersion = (lastVersion?.v ?? 0) + 1;
    this.db
      .getDb()
      .prepare(
        `INSERT INTO arch_docs (id, repo_id, content, version, generated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), repoId, markdown, nextVersion, Date.now());

    return result;
  }

  getHistory(repoId: string): { version: number; generatedAt: number }[] {
    return this.db
      .getDb()
      .prepare(
        `SELECT version, generated_at as generatedAt FROM arch_docs WHERE repo_id = ? ORDER BY version DESC`,
      )
      .all(repoId) as any[];
  }

  getVersion(
    repoId: string,
    version: number,
  ): { version: number; content: string; generatedAt: number } {
    const row = this.db
      .getDb()
      .prepare(
        `SELECT version, content, generated_at as generatedAt FROM arch_docs WHERE repo_id = ? AND version = ?`,
      )
      .get(repoId, version) as any;
    if (!row)
      throw new NotFoundException(
        `Arch doc version ${version} not found for repo ${repoId}`,
      );
    return row;
  }

  // ── LLM: architecture summary ────────────────────────────────────────────

  private async generateSummary(
    repoName: string,
    fileMap: Map<string, string>,
  ): Promise<string> {
    // ── 1. Directory tree ──
    const dirTree = this.buildDirectoryTree(fileMap);

    // ── 2. Parsed dependencies from manifest files ──
    const deps = this.extractDependencies(fileMap);
    const depSummary =
      deps.length > 0 ? deps.slice(0, 60).join(', ') : 'none detected';

    // ── 3. Entry point detection ──
    const entryPoints = this.detectEntryPoints(fileMap);

    // ── 4. Gather representative file contents ──
    // High-priority: config/manifest/readme files (architecture-defining)
    const highPatterns = [
      'readme',
      'package.json',
      'requirements.txt',
      'pyproject.toml',
      'setup.py',
      'pipfile',
      'pom.xml',
      'build.gradle',
      'go.mod',
      'cargo.toml',
      '.csproj',
      '.sln',
      'gemfile',
      'composer.json',
      'docker-compose',
      'dockerfile',
      'makefile',
      '.env.example',
      'tsconfig',
      'nest-cli',
      'angular.json',
      'next.config',
      'vite.config',
      'webpack.config',
    ];
    // Medium-priority: core source files that reveal architecture
    const medPatterns = [
      'main.',
      'index.',
      'app.',
      'server.',
      'config',
      'route',
      'controller',
      'service',
      'model',
      'schema',
      'entity',
      'middleware',
      'module',
      'views',
      'urls',
      'serializer',
      'manage.py',
      'wsgi',
      'asgi',
      'settings',
      'application',
      'repository',
      'dto',
      'mapper',
      'handler',
      'provider',
      'guard',
      'interceptor',
      'filter',
      'pipe',
      'gateway',
      'resolver',
      'cmd/',
      'internal/',
      'gemspec',
      'rakefile',
    ];

    const highFiles: string[] = [];
    const medFiles: string[] = [];
    for (const [fp, content] of fileMap) {
      const lower = fp.toLowerCase();
      if (highPatterns.some((p) => lower.includes(p)) && highFiles.length < 6) {
        highFiles.push(`### ${fp}\n${content.slice(0, 2000)}`);
      } else if (
        medPatterns.some((p) => lower.includes(p)) &&
        medFiles.length < 10
      ) {
        medFiles.push(`### ${fp}\n${content.slice(0, 1500)}`);
      }
    }

    // ── 5. Build the prompt ──
    const prompt = [
      `TASK: Write an architecture documentation document for the "${repoName}" repository.`,
      'Use ONLY the reference material below. Do NOT suggest fixes, improvements, or code reviews.',
      'Output a factual description of what this system IS and how it works.',
      '',
      '---',
      'REFERENCE MATERIAL:',
      '---',
      '',
      `Repository name: ${repoName}`,
      `Total files: ${fileMap.size}`,
      '',
      '### Directory Structure',
      dirTree,
      '',
      `### Dependencies (${deps.length} detected)`,
      depSummary,
      '',
      `### Entry Points`,
      entryPoints.length > 0 ? entryPoints.join('\n') : 'none detected',
      '',
      '### High-priority files (manifests, configs, READMEs)',
      highFiles.join('\n\n'),
      '',
      '### Core source files',
      medFiles.join('\n\n'),
      '',
      '---',
      'END OF REFERENCE MATERIAL.',
      '---',
      '',
      'Now write the architecture document following the sections specified in your instructions.',
      'Do NOT review, critique, or suggest improvements to the code. Only DESCRIBE the architecture.',
    ].join('\n');

    const systemPrompt = [
      'You are a principal software architect writing internal architecture documentation.',
      'Your ONLY job is to DESCRIBE the architecture of the repository — what it is, how it works, and how its parts connect.',
      '',
      'CRITICAL: You are NOT reviewing code. You are NOT suggesting improvements. You are NOT fixing bugs.',
      'You are writing a factual reference document that describes the system as it exists.',
      '',
      'Write a comprehensive architecture document covering ALL of the following sections.',
      'Each section must be substantive — use prose paragraphs with specific file paths, class names, and function names.',
      '',
      '## Required sections',
      '',
      '### 1. Purpose & Domain',
      'What problem does this system solve? What is the business or technical domain?',
      'What are the primary capabilities?',
      '',
      '### 2. Tech Stack',
      'List every framework, runtime, language, database, queue, and third-party service visible in the dependencies and imports.',
      'For each, explain its role in the system — not just its name.',
      'Base this STRICTLY on the dependency list and file contents provided.',
      '',
      '### 3. Module & Directory Structure',
      'Walk through the directory tree provided above.',
      'Describe what each top-level directory and significant subdirectory is responsible for.',
      'Explain ownership boundaries between modules.',
      '',
      '### 4. Data Flow',
      'Trace how a typical request or operation flows through the system end-to-end.',
      'Name the specific files, classes, and functions at each step.',
      'If multiple flows exist (HTTP request, background job, event-driven), describe each.',
      '',
      '### 5. Key Abstractions & Patterns',
      'Identify design patterns (DI, repository, middleware pipeline, event-driven, etc.) with file path references.',
      '',
      '### 6. Entry Points',
      'List every entry point: bootstrap files, HTTP handlers, CLI commands, cron jobs, message consumers.',
      'Include file paths from the entry points section above.',
      '',
      '### 7. External Dependencies & Integrations',
      'List external services, databases, queues, or APIs this system integrates with.',
      'Explain how each integration works: which module initiates it, what protocol, what data flows.',
      '',
      '### 8. Configuration & Environment',
      'List significant environment variables and configuration files and what they control.',
      '',
      '## Rules',
      '- ONLY describe what you can directly verify from the provided files, dependencies, and directory structure.',
      '- DO NOT invent features, libraries, or patterns that are not visible in the context.',
      '- Reference specific file paths using `backticks`.',
      '- If a section has insufficient context, write "Insufficient context from available files" for that section.',
    ].join('\n');

    try {
      this.logger.log(
        `:::::::: prompt ::::::::::::\n${prompt}\n::::::::::::::::::::::::::`,
      );

      const response = await this.llm.chat(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        { temperature: 0.1, maxTokens: 2500 },
      );
      return response.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    } catch (err: any) {
      this.logger.warn('LLM summary failed', err?.message);
      return `Repository "${repoName}" with ${fileMap.size} files. LLM generation failed — please retry.`;
    }
  }

  // ── Extract dependencies from manifest files ─────────────────────────────

  private extractDependencies(fileMap: Map<string, string>): string[] {
    const deps: string[] = [];

    for (const [fp, content] of fileMap) {
      const lower = fp.toLowerCase();

      if (lower.endsWith('package.json')) {
        try {
          const pkg = JSON.parse(content);
          if (pkg.dependencies) deps.push(...Object.keys(pkg.dependencies));
          if (pkg.devDependencies)
            deps.push(...Object.keys(pkg.devDependencies));
        } catch {
          /* malformed */
        }
      }

      if (lower.endsWith('requirements.txt')) {
        for (const line of content.split('\n')) {
          const name = line
            .trim()
            .split(/[=<>!~[]/)[0]
            .trim();
          if (name && !name.startsWith('#') && !name.startsWith('-'))
            deps.push(name);
        }
      }

      if (lower.endsWith('pyproject.toml')) {
        const depBlock = content.match(
          /\[(?:project\.)?dependencies\]([\s\S]*?)(?=\n\[|$)/,
        );
        if (depBlock) {
          for (const line of depBlock[1].split('\n')) {
            const name = line
              .trim()
              .split(/[=<>!~,\s[]/)[0]
              .trim();
            if (name && !name.startsWith('#')) deps.push(name);
          }
        }
      }

      if (lower.endsWith('go.mod')) {
        const requireMatch = content.match(/require\s*\(([\s\S]*?)\)/);
        if (requireMatch) {
          for (const line of requireMatch[1].split('\n')) {
            const pkg = line.trim().split(/\s/)[0];
            if (pkg) deps.push(pkg.split('/').pop() || pkg);
          }
        }
      }

      if (lower === 'gemfile' || lower.endsWith('/gemfile')) {
        const gemRegex = /gem\s+['"]([^'"]+)['"]/g;
        let m: RegExpExecArray | null;
        while ((m = gemRegex.exec(content))) deps.push(m[1]);
      }

      if (lower.endsWith('composer.json')) {
        try {
          const comp = JSON.parse(content);
          if (comp.require) deps.push(...Object.keys(comp.require));
        } catch {
          /* malformed */
        }
      }

      if (lower.endsWith('pom.xml')) {
        const artRegex = /<artifactId>([^<]+)<\/artifactId>/g;
        let m: RegExpExecArray | null;
        while ((m = artRegex.exec(content))) deps.push(m[1]);
      }

      if (lower.endsWith('cargo.toml')) {
        const depSection = content.match(
          /\[dependencies\]([\s\S]*?)(?=\n\[|$)/,
        );
        if (depSection) {
          for (const line of depSection[1].split('\n')) {
            const name = line.trim().split(/\s*=/)[0].trim();
            if (name) deps.push(name);
          }
        }
      }

      if (
        lower.endsWith('build.gradle') ||
        lower.endsWith('build.gradle.kts')
      ) {
        const implRegex =
          /(?:implementation|api|compile)\s*\(?['"]([^'"]+)['"]/g;
        let m: RegExpExecArray | null;
        while ((m = implRegex.exec(content))) {
          const parts = m[1].split(':');
          deps.push(parts.length >= 2 ? parts[1] : m[1]);
        }
      }
    }

    return [...new Set(deps)];
  }

  // ── Detect entry points ───────────────────────────────────────────────────

  private detectEntryPoints(fileMap: Map<string, string>): string[] {
    const entryPatterns = [
      'main.ts',
      'main.js',
      'index.ts',
      'index.js',
      'app.ts',
      'app.js',
      'server.ts',
      'server.js',
      'main.py',
      'app.py',
      'manage.py',
      'wsgi.py',
      'asgi.py',
      '__main__.py',
      'main.go',
      'main.rs',
      'lib.rs',
      'program.cs',
      'startup.cs',
      'application.java',
      'main.java',
      'application.kt',
      'main.kt',
      'config.ru',
      'index.php',
    ];
    return [...fileMap.keys()]
      .filter((fp) => {
        const name = (fp.split('/').pop() ?? '').toLowerCase();
        return entryPatterns.some((p) => name === p || name.startsWith(p));
      })
      .slice(0, 15);
  }

  // ── LLM: architecture diagram (detailed) ──────────────────────────────────

  private async generateArchitectureDiagram(
    repoName: string,
    fileMap: Map<string, string>,
  ): Promise<string> {
    const dirTree = this.buildDirectoryTree(fileMap);
    const deps = this.extractDependencies(fileMap);
    const entryPoints = this.detectEntryPoints(fileMap);

    // Gather key source files for the LLM to understand relationships
    const keyPatterns = [
      'module',
      'controller',
      'service',
      'middleware',
      'guard',
      'gateway',
      'resolver',
      'provider',
      'route',
      'handler',
      'config',
      'main.',
      'app.',
      'server.',
      'index.',
      'model',
      'entity',
      'schema',
      'repository',
      'views',
      'urls',
    ];
    const keySnippets: string[] = [];
    for (const [fp, content] of fileMap) {
      const lower = fp.toLowerCase();
      if (
        keyPatterns.some((p) => lower.includes(p)) &&
        keySnippets.length < 12
      ) {
        keySnippets.push(`### ${fp}\n${content.slice(0, 1000)}`);
      }
    }

    const prompt = [
      `TASK: Generate a DETAILED Mermaid architecture diagram for "${repoName}".`,
      'The diagram should give a complete picture of the system architecture at a glance.',
      '',
      '---',
      'REFERENCE DATA:',
      '---',
      '',
      '## Directory Structure',
      dirTree,
      '',
      `## Dependencies (${deps.length})`,
      deps.slice(0, 50).join(', ') || 'none detected',
      '',
      '## Entry Points',
      entryPoints.length > 0 ? entryPoints.join('\n') : 'none detected',
      '',
      '## Key Source Files',
      keySnippets.join('\n\n'),
      '',
      '---',
      'END OF REFERENCE DATA.',
      '---',
    ].join('\n');

    const systemPrompt = [
      'You are a senior software architect. Generate a DETAILED Mermaid architecture diagram.',
      '',
      'The diagram must be comprehensive enough that someone can understand the entire system architecture just by reading it.',
      '',
      'DIAGRAM REQUIREMENTS:',
      '- Use `graph TD` (top-down) layout.',
      '- Create `subgraph` blocks for EACH architectural layer or domain with descriptive titles.',
      '  Examples: "API Layer", "Service Layer", "Data Layer", "External Services", "Auth", "Background Jobs".',
      '- Show EVERY significant module/controller/service as a separate node inside its subgraph.',
      '- Label nodes with their actual names from the code (e.g., "ScheduleService", "AuthGuard", "UserController").',
      '- Show data flow with labeled arrows where possible (e.g., `-->|"HTTP"| `, `-->|"SQL"| `).',
      '- Include external systems: databases, caches (Redis), message queues, third-party APIs.',
      '- Show middleware, guards, interceptors, and pipes in the request pipeline if they exist.',
      '- Aim for 20-35 nodes for a meaningful, detailed diagram.',
      '- Use descriptive node labels: `NodeId["Actual Name"]` format.',
      '- Style subgraphs with clear boundaries.',
      '',
      'FORMAT — output ONLY the mermaid code block:',
      '```mermaid',
      'graph TD',
      '  ...',
      '```',
      '',
      'RULES:',
      '- Each node ID must be a unique simple alphanumeric string (no special chars or spaces in IDs).',
      '- Node IDs must be GLOBALLY unique across ALL subgraphs. If two subgraphs share a concept, prefix the ID (e.g. Auth_FlyWayConfig vs Employee_FlyWayConfig).',
      '- A node ID must NOT be the same as any subgraph name.',
      '- Do NOT create self-referencing edges (A --> A).',
      '- Edge labels must NOT use quotes. Write |label| not |"label"|.',
      '- Each edge must connect exactly TWO nodes. Do NOT use comma-separated targets like A --> B, C. Instead write A --> B and A --> C on separate lines.',
      '- ONLY include components visible in the provided data. Do NOT invent.',
      '- Do NOT output any text before or after the mermaid code block.',
    ].join('\n');

    try {
      const response = await this.llm.chat(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        { temperature: 0.1, maxTokens: 1500 },
      );
      const cleaned = response.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      this.logger.debug(
        `LLM diagram response (${cleaned.length} chars): ${cleaned.slice(0, 200)}...`,
      );

      // Try fenced mermaid block first (flexible whitespace / line endings)
      const mermaidMatch = cleaned.match(/```\s*mermaid\s*\r?\n([\s\S]*?)```/);
      if (mermaidMatch) return this.sanitizeMermaid(mermaidMatch[1].trim());

      // Fallback: extract raw graph/flowchart definition without fences
      const rawGraph = cleaned.match(
        /((?:graph|flowchart)\s+(?:TD|LR|TB|RL|BT)[\s\S]{20,})/,
      );
      if (rawGraph) return this.sanitizeMermaid(rawGraph[1].trim());

      this.logger.warn('Could not extract mermaid from LLM response');
      return 'graph TD\n  A["No diagram generated"]';
    } catch (err: any) {
      this.logger.warn('LLM diagram generation failed', err?.message);
      return 'graph TD\n  A["Generation failed"]';
    }
  }

  // ── Mermaid sanitisation ─────────────────────────────────────────────────

  /** Fix common LLM mistakes that produce invalid mermaid syntax. */
  private sanitizeMermaid(diagram: string): string {
    let result = diagram
      .split('\n')
      .flatMap((line) => {
        // Remove quotes inside edge labels: |"label"| → |label|
        const fixed = line.replace(/\|\s*"([^"]*?)"\s*\|/g, '|$1|');

        // Expand comma-separated targets into individual edges
        const commaTarget = fixed.match(
          /^(\s*)(\S+)\s*(-->|---|-.->|==>|<-->|--o|--x|<--\|?[^|]*\|?)\s*(\S+(?:,\s*\S+)+)\s*$/,
        );
        if (commaTarget) {
          const [, indent, src, arrow, targets] = commaTarget;
          return targets
            .split(/,\s*/)
            .map((t) => `${indent}${src} ${arrow} ${t}`);
        }
        return [fixed];
      })
      .join('\n');

    // Deduplicate node IDs across subgraphs and resolve node/subgraph
    // name collisions (e.g. subgraph Employee containing node Employee).
    const subgraphNames = new Set<string>();
    for (const m of result.matchAll(/^\s*subgraph\s+(\S+)/gm)) {
      subgraphNames.add(m[1]);
    }

    result = this.deduplicateNodeIds(result, subgraphNames);

    return result;
  }

  /** Prefix duplicate node IDs with their subgraph name to make them unique. */
  private deduplicateNodeIds(
    diagram: string,
    subgraphNames: Set<string>,
  ): string {
    const lines = diagram.split('\n');
    const globalIds = new Map<string, string>(); // id -> first subgraph
    let currentSubgraph: string | null = null;
    const renames = new Map<string, Map<string, string>>(); // subgraph -> (oldId -> newId)

    // Pass 1: find duplicates and build rename map
    for (const line of lines) {
      const trimmed = line.trim();
      const sgMatch = trimmed.match(/^subgraph\s+(\S+)/);
      if (sgMatch) {
        currentSubgraph = sgMatch[1];
        continue;
      }
      if (trimmed === 'end') {
        currentSubgraph = null;
        continue;
      }
      if (!currentSubgraph) continue;
      if (
        trimmed.includes('-->') ||
        trimmed.includes('---') ||
        trimmed.includes('==>') ||
        trimmed.startsWith('style ') ||
        !trimmed
      )
        continue;

      const idMatch = trimmed.match(/^(\w+)/);
      if (!idMatch) continue;
      const id = idMatch[1];

      if (
        subgraphNames.has(id) ||
        (globalIds.has(id) && globalIds.get(id) !== currentSubgraph)
      ) {
        // Duplicate or conflicts with subgraph name - needs rename
        const prefix = currentSubgraph.replace(/\s+/g, '');
        const newId = `${prefix}_${id}`;
        if (!renames.has(currentSubgraph)) {
          renames.set(currentSubgraph, new Map());
        }
        renames.get(currentSubgraph)!.set(id, newId);
      }
      if (!globalIds.has(id)) globalIds.set(id, currentSubgraph);
    }

    if (renames.size === 0) return diagram;

    // Pass 2: apply renames within subgraph blocks
    const output: string[] = [];
    currentSubgraph = null;
    for (const line of lines) {
      const trimmed = line.trim();
      const sgMatch = trimmed.match(/^subgraph\s+(\S+)/);
      if (sgMatch) {
        currentSubgraph = sgMatch[1];
        output.push(line);
        continue;
      }
      if (trimmed === 'end') {
        currentSubgraph = null;
        output.push(line);
        continue;
      }

      let newLine = line;
      if (currentSubgraph && renames.has(currentSubgraph)) {
        const map = renames.get(currentSubgraph)!;
        for (const [oldId, newId] of map) {
          newLine = newLine.replace(new RegExp(`\\b${oldId}\\b`, 'g'), newId);
        }
      }
      // Also replace references in edges outside subgraphs
      if (!currentSubgraph) {
        // For edges, we need to apply ALL renames — but only for the
        // second (duplicate) subgraph's IDs, not the first occurrence.
        for (const [, map] of renames) {
          for (const [oldId, newId] of map) {
            // Only rename if this line references an edge endpoint that
            // should point to the renamed node. We use word boundaries.
            newLine = newLine.replace(new RegExp(`\\b${oldId}\\b`, 'g'), newId);
          }
        }
      }
      output.push(newLine);
    }

    return output.join('\n');
  }

  // ── Directory tree (compact) ──────────────────────────────────────────────

  private buildDirectoryTree(fileMap: Map<string, string>): string {
    const dirs = new Map<string, string[]>();
    for (const filePath of fileMap.keys()) {
      const parts = filePath.split('/');
      const dir =
        parts.length > 1
          ? parts.slice(0, Math.min(parts.length - 1, 3)).join('/')
          : '.';
      if (!dirs.has(dir)) dirs.set(dir, []);
      dirs.get(dir)!.push(parts[parts.length - 1]);
    }
    return [...dirs.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dir, files]) => `  ${dir}/ (${files.length}: ${files.join(', ')})`)
      .join('\n');
  }

  // ── Markdown assembly ─────────────────────────────────────────────────────

  private assembleMarkdown(
    repoName: string,
    summary: string,
    architectureDiagram: string,
  ): string {
    return [
      `# Architecture: ${repoName}`,
      '',
      `> Generated: ${new Date().toISOString()}`,
      '',
      '## Overview',
      summary,
      '',
      '## Architecture Diagram',
      '```mermaid',
      architectureDiagram,
      '```',
    ].join('\n');
  }
}
