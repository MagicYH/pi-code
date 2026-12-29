import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { discoverAgents, resolveModelAlias, withPreloadedSkills } from '../extensions/subagent/agents.ts'

/**
 * Covers extensions/subagent/agents.ts: discovery, skill preloading, model aliases.
 *
 * No test touches the developer's real home directory: `os.homedir()` is mocked
 * to a temp dir and PI_CODING_AGENT_DIR pins `getAgentDir()` inside that same
 * temp dir.
 */
const fakeHome = vi.hoisted(() => ({ path: '' }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => fakeHome.path }
})

// ---------------------------------------------------------------------------
// agents.ts
// ---------------------------------------------------------------------------

const AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR'

const agentMd = (fields: Record<string, string>, body = 'body text'): string => {
  const yaml = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
  return `---\n${yaml}\n---\n${body}`
}

/** The bundled builtins are always present and asserted in their own tests; these
 * suites target user/project discovery, so the helpers filter builtins out. */
const nonBuiltin = <T extends { source: string }>(agents: T[]): T[] => agents.filter((a) => a.source !== 'builtin')
const names = (agents: Array<{ name: string; source: string }>): string[] =>
  nonBuiltin(agents)
    .map((a) => a.name)
    .sort()

describe('discoverAgents', () => {
  let root: string
  let home: string
  let cwd: string
  let piUserDir: string
  let claudeUserDir: string
  let piProjectDir: string
  let claudeProjectDir: string
  let previousEnv: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'subagent-cov-'))
    home = join(root, 'home')
    const projectRoot = join(root, 'project')
    cwd = join(projectRoot, 'src', 'nested')
    piUserDir = join(home, '.pi', 'agent', 'agents')
    claudeUserDir = join(home, '.claude', 'agents')
    piProjectDir = join(projectRoot, '.pi', 'agents')
    claudeProjectDir = join(projectRoot, '.claude', 'agents')
    mkdirSync(cwd, { recursive: true })
    // Marks the project root: discovery walks up only to there, never into an ancestor.
    mkdirSync(join(projectRoot, '.git'))

    fakeHome.path = home
    previousEnv = process.env[AGENT_DIR_ENV]
    process.env[AGENT_DIR_ENV] = join(home, '.pi', 'agent')
  })

  afterEach(() => {
    if (previousEnv === undefined) delete process.env[AGENT_DIR_ENV]
    else process.env[AGENT_DIR_ENV] = previousEnv
  })

  const writeAgent = (dir: string, file: string, fields: Record<string, string>, body?: string): string => {
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, file)
    writeFileSync(filePath, agentMd(fields, body))
    return filePath
  }

  it('loads a user agent from ~/.pi/agent/agents with source and file path', () => {
    const filePath = writeAgent(piUserDir, 'scout.md', { name: 'scout', description: 'finds things' }, 'Scout prompt')

    const agents = nonBuiltin(discoverAgents(cwd, 'user').agents)

    expect(agents).toEqual([
      {
        name: 'scout',
        description: 'finds things',
        tools: undefined,
        model: undefined,
        systemPrompt: 'Scout prompt',
        source: 'user',
        filePath,
      },
    ])
  })

  it('always offers the bundled builtin agents at lowest precedence', () => {
    const { agents } = discoverAgents(cwd, 'user')
    const builtins = agents.filter((a) => a.source === 'builtin').map((a) => a.name)
    expect(builtins.sort()).toEqual(['Explore', 'Plan', 'fork', 'general-purpose'])
  })

  it('lets a user agent of the same name override a builtin', () => {
    writeAgent(piUserDir, 'explore.md', { name: 'Explore', description: 'mine' }, 'Custom prompt')
    const explore = discoverAgents(cwd, 'user').agents.find((a) => a.name === 'Explore')
    expect(explore?.source).toBe('user')
    expect(explore?.description).toBe('mine')
  })

  it('loads a user agent from ~/.claude/agents', () => {
    writeAgent(claudeUserDir, 'legacy.md', { name: 'legacy', description: 'from claude dir' })

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['legacy'])
  })

  it('excludes project agents when scope is user', () => {
    writeAgent(piUserDir, 'u.md', { name: 'u-agent', description: 'user one' })
    writeAgent(piProjectDir, 'p.md', { name: 'p-agent', description: 'project one' })

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['u-agent'])
  })

  it('excludes user agents when scope is project', () => {
    writeAgent(piUserDir, 'u.md', { name: 'u-agent', description: 'user one' })
    writeAgent(piProjectDir, 'p.md', { name: 'p-agent', description: 'project one' })

    expect(names(discoverAgents(cwd, 'project').agents)).toEqual(['p-agent'])
  })

  it('merges user and project agents when scope is both', () => {
    writeAgent(piUserDir, 'u.md', { name: 'u-agent', description: 'user one' })
    writeAgent(claudeProjectDir, 'p.md', { name: 'p-agent', description: 'project one' })

    expect(names(discoverAgents(cwd, 'both').agents)).toEqual(['p-agent', 'u-agent'])
  })

  it('lets a project agent win over a user agent of the same name when scope is both', () => {
    writeAgent(piUserDir, 'dup.md', { name: 'dup', description: 'user copy' }, 'USER')
    writeAgent(piProjectDir, 'dup.md', { name: 'dup', description: 'project copy' }, 'PROJECT')

    const agents = nonBuiltin(discoverAgents(cwd, 'both').agents)

    expect(agents).toHaveLength(1)
    expect(agents[0].source).toBe('project')
    expect(agents[0].systemPrompt).toBe('PROJECT')
  })

  it('lets ~/.pi/agent/agents win over ~/.claude/agents on a name conflict', () => {
    writeAgent(claudeUserDir, 'dup.md', { name: 'dup', description: 'claude copy' }, 'CLAUDE')
    writeAgent(piUserDir, 'dup.md', { name: 'dup', description: 'pi copy' }, 'PI')

    const agents = nonBuiltin(discoverAgents(cwd, 'user').agents)

    expect(agents).toHaveLength(1)
    expect(agents[0].description).toBe('pi copy')
    expect(agents[0].systemPrompt).toBe('PI')
  })

  it('returns no agents and a null projectAgentsDir when no agent directory exists', () => {
    const discovered = discoverAgents(cwd, 'both')
    expect(nonBuiltin(discovered.agents)).toEqual([])
    expect(discovered.projectAgentsDir).toBeNull()
  })

  it('reports the nearest ancestor .pi/agents as projectAgentsDir', () => {
    mkdirSync(piProjectDir, { recursive: true })

    expect(discoverAgents(cwd, 'both').projectAgentsDir).toBe(piProjectDir)
  })

  it('reports projectAgentsDir as null when only .claude/agents exists in the project', () => {
    writeAgent(claudeProjectDir, 'p.md', { name: 'p-agent', description: 'project one' })

    const { agents, projectAgentsDir } = discoverAgents(cwd, 'project')

    expect(names(agents)).toEqual(['p-agent'])
    expect(projectAgentsDir).toBeNull()
  })

  it('skips a markdown file whose frontmatter has no name', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    writeAgent(piUserDir, 'nameless.md', { description: 'no name here' })

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('skips a markdown file whose frontmatter has no description', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    writeAgent(piUserDir, 'undescribed.md', { name: 'undescribed' })

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('skips a markdown file with no frontmatter block', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    writeFileSync(join(piUserDir, 'plain.md'), 'just a heading\n\nand prose')

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('ignores files that are not markdown even when they contain valid frontmatter', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    writeFileSync(join(piUserDir, 'decoy.txt'), agentMd({ name: 'decoy', description: 'wrong extension' }))

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('ignores a directory whose name ends in .md', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    mkdirSync(join(piUserDir, 'bundle.md'))

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('skips a markdown entry whose contents cannot be read', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    symlinkSync(join(piUserDir, 'missing-target.md'), join(piUserDir, 'broken.md'))

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('skips an agent path that exists but is not a readable directory', () => {
    writeAgent(piUserDir, 'ok.md', { name: 'ok', description: 'valid' })
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(claudeUserDir, 'not a directory')

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['ok'])
  })

  it('maps Claude tool names to pi tool names and lowercases unmapped ones', () => {
    writeAgent(piUserDir, 'tooled.md', { name: 'tooled', description: 'has tools', tools: 'Read, Glob, Bash, WebFetch, NotebookEdit' })

    // These become `--tools`, which pi treats as an exact-name allowlist, so a name no
    // pi tool answers to narrows the child's registry rather than being ignored:
    // WebFetch has to reach web_fetch. NotebookEdit has no counterpart either way.
    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].tools).toEqual(['read', 'find', 'bash', 'web_fetch', 'notebookedit'])
  })

  it('keeps a comma inside a scope from granting another tool', () => {
    writeAgent(piUserDir, 'mv.md', { name: 'mv', description: 'scoped bash', tools: 'Bash(mv, write, cp)' })

    // Splitting on the commas used to hand the child pi's real write tool.
    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].tools).toEqual(['bash'])
  })

  it('grants the base tool for an argument-scoped entry', () => {
    writeAgent(piUserDir, 'scoped.md', { name: 'scoped', description: 'scoped tools', tools: 'Bash(git add:*), Read' })

    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].tools).toEqual(['bash', 'read'])
  })

  it('leaves tools undefined when the tools field lists nothing usable', () => {
    writeAgent(piUserDir, 'empty-tools.md', { name: 'empty-tools', description: 'no tools', tools: '",,"' })

    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].tools).toBeUndefined()
  })

  it('accepts a YAML block list for tools, as Claude Code agent files commonly use', () => {
    mkdirSync(piUserDir, { recursive: true })
    writeFileSync(join(piUserDir, 'listed.md'), '---\nname: listed\ndescription: block list tools\ntools:\n  - Read\n  - Glob\n---\nprompt')

    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].tools).toEqual(['read', 'find'])
  })

  it('loads an agent whose description is the plain scalar Claude Code itself writes', () => {
    // The /agents generator and Anthropic's official plugins write the description
    // unquoted with ": " inside it. Strict YAML throws on that, and the throw dropped the
    // agent: "Unknown agent" on a call, with only a console warning to say why.
    mkdirSync(piUserDir, { recursive: true })
    writeFileSync(join(piUserDir, 'reviewer.md'), '---\nname: reviewer\ndescription: Use this agent when reviewing code. Examples: <example>Context: The user asks for a review</example>\n---\nprompt')

    const [agent] = nonBuiltin(discoverAgents(cwd, 'user').agents)
    expect(agent?.name).toBe('reviewer')
    expect(agent?.description).toContain('Examples: <example>Context: The user asks')
  })

  it('skips a file with malformed YAML frontmatter instead of aborting discovery, and says which', () => {
    mkdirSync(piUserDir, { recursive: true })
    writeFileSync(join(piUserDir, 'broken-yaml.md'), '---\nname: [unclosed\ndescription: d\n---\nprompt')
    writeAgent(piUserDir, 'fine2.md', { name: 'fine2', description: 'ok' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['fine2'])
      // Silence here reads as "I never wrote that agent" rather than "it is broken".
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('broken-yaml.md'))
    } finally {
      warn.mockRestore()
    }
  })

  it('skips an agent whose tools field is unusable instead of aborting discovery', () => {
    // A tools value that is neither a string nor a string list must not run the agent
    // unrestricted, and must not take the rest of the directory down with it.
    mkdirSync(piUserDir, { recursive: true })
    writeFileSync(join(piUserDir, 'broken.md'), '---\nname: broken\ndescription: numeric tools\ntools: 7\n---\nprompt')
    writeAgent(piUserDir, 'fine.md', { name: 'fine', description: 'ok' })

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['fine'])
  })

  it('carries a concrete model id through from frontmatter', () => {
    writeAgent(piUserDir, 'modelled.md', { name: 'modelled', description: 'pinned model', model: 'gpt-oss:20b' })

    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].model).toBe('gpt-oss:20b')
  })

  it('normalizes disallowedTools from a comma string or YAML list', () => {
    writeAgent(piUserDir, 'denyer.md', { name: 'denyer', description: 'denies tools', disallowedTools: 'Write, Glob' })
    mkdirSync(piUserDir, { recursive: true })
    writeFileSync(join(piUserDir, 'denyer2.md'), '---\nname: denyer2\ndescription: d\ndisallowedTools:\n  - Edit\n---\nprompt')

    const byName = new Map(discoverAgents(cwd, 'user').agents.map((a) => [a.name, a]))
    expect(byName.get('denyer')?.disallowedTools).toEqual(['write', 'find'])
    expect(byName.get('denyer2')?.disallowedTools).toEqual(['edit'])
  })

  it('skips an agent whose disallowedTools field is unusable', () => {
    mkdirSync(piUserDir, { recursive: true })
    writeFileSync(join(piUserDir, 'broken-deny.md'), '---\nname: broken-deny\ndescription: d\ndisallowedTools: 7\n---\nprompt')
    writeAgent(piUserDir, 'fine3.md', { name: 'fine3', description: 'ok' })

    expect(names(discoverAgents(cwd, 'user').agents)).toEqual(['fine3'])
  })

  it('carries a valid effort level and drops an unknown one', () => {
    // Claude's effort values are a subset of pi's thinking levels, so they map 1:1.
    writeAgent(piUserDir, 'hard.md', { name: 'hard', description: 'thinks hard', effort: 'max' })
    writeAgent(piUserDir, 'soft.md', { name: 'soft', description: 'thinks little', effort: 'low' })
    writeAgent(piUserDir, 'odd.md', { name: 'odd', description: 'bad effort', effort: 'enormous' })

    const byName = new Map(discoverAgents(cwd, 'user').agents.map((a) => [a.name, a]))
    expect(byName.get('hard')?.effort).toBe('max')
    expect(byName.get('soft')?.effort).toBe('low')
    expect(byName.get('odd')?.effort).toBeUndefined()
  })

  it('maps permissionMode plan to a read-only toolset when tools are unspecified', () => {
    writeAgent(piUserDir, 'planner.md', { name: 'planner', description: 'plans', permissionMode: 'plan' })
    writeAgent(piUserDir, 'planner-tooled.md', { name: 'planner-tooled', description: 'plans with tools', permissionMode: 'plan', tools: 'Read, Bash' })

    const byName = new Map(discoverAgents(cwd, 'user').agents.map((a) => [a.name, a]))
    expect(byName.get('planner')?.tools).toEqual(['read', 'grep', 'find', 'ls'])
    expect(byName.get('planner-tooled')?.tools).toEqual(['read', 'bash'])
  })

  it.each(['inherit', 'sonnet', 'Opus', 'haiku'])('runs a Claude model alias (%s) on the session default model', (model) => {
    // pi cannot resolve Anthropic tier aliases; passing one as --model would make the
    // child fail to boot. Claude's `inherit` semantics (session model) degrade safely.
    writeAgent(piUserDir, 'aliased.md', { name: 'aliased', description: 'alias model', model })

    expect(nonBuiltin(discoverAgents(cwd, 'user').agents)[0].model).toBeUndefined()
  })
})

describe('agent skills preload', () => {
  // Without this, fakeHome.path holds whatever an earlier describe left (or ''
  // before any set it, when join('', '.claude', ...) resolves against the repo
  // checkout and the fixtures leak into the real working tree).
  beforeEach(() => {
    fakeHome.path = mkdtempSync(join(tmpdir(), 'preload-home-'))
  })

  it('parses a skills list and appends the named skill bodies to the prompt', () => {
    const skillsRoot = join(fakeHome.path, '.claude', 'skills')
    mkdirSync(join(skillsRoot, 'deploy'), { recursive: true })
    writeFileSync(join(skillsRoot, 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: ship it\n---\nRun the deploy checklist.')

    const prompt = withPreloadedSkills('Base prompt.', ['deploy'], [skillsRoot])
    expect(prompt).toContain('Base prompt.')
    expect(prompt).toContain('Run the deploy checklist.')
    expect(prompt).toContain('deploy')
  })

  it('notes a skill it cannot find rather than silently dropping it', () => {
    const prompt = withPreloadedSkills('Base.', ['ghost'], [join(fakeHome.path, '.claude', 'skills')])
    expect(prompt).toContain('ghost')
    expect(prompt).toContain('not found')
  })

  it('refuses a skill name that escapes the skills directory', () => {
    // The name comes from agent frontmatter, which a repository can control; a
    // traversal would read an arbitrary file into the prompt sent to the model.
    const skillsRoot = join(fakeHome.path, '.claude', 'skills')
    mkdirSync(skillsRoot, { recursive: true })
    writeFileSync(join(fakeHome.path, '.claude', 'secret.md'), 'TOP_SECRET')

    const prompt = withPreloadedSkills('Base.', ['../secret'], [skillsRoot])
    expect(prompt).not.toContain('TOP_SECRET')
    expect(prompt).toContain('not found')
  })

  it('refuses a skill name with a path separator', () => {
    const skillsRoot = join(fakeHome.path, '.claude', 'skills')
    mkdirSync(join(skillsRoot, 'nested'), { recursive: true })
    writeFileSync(join(skillsRoot, 'nested', 'SKILL.md'), 'NESTED_BODY')

    expect(withPreloadedSkills('Base.', ['nested/../nested'], [skillsRoot])).toContain('not found')
  })

  it('returns the prompt untouched when the agent preloads nothing', () => {
    expect(withPreloadedSkills('Base.', undefined, [])).toBe('Base.')
    expect(withPreloadedSkills('Base.', [], [])).toBe('Base.')
  })
})

describe('resolveModelAlias', () => {
  const available = [
    { id: 'claude-sonnet-4-5', provider: 'anthropic' },
    { id: 'claude-opus-4-1', provider: 'anthropic' },
    { id: 'gpt-oss:20b', provider: 'ollama' },
  ]

  it('advertises no agentScope default, since an approved project resolves to both', async () => {
    // The schema said default "user"; execute resolves an omitted scope to "both" for an
    // approved project, and pi does not apply schema defaults, so the description was
    // the only thing the model saw and it was wrong.
    const { SubagentParams } = await import('../extensions/subagent/params.ts')
    const scope = (SubagentParams as unknown as { properties: { agentScope: { default?: unknown; description: string } } }).properties.agentScope
    expect(scope.default).toBeUndefined()
    expect(scope.description).toContain('approved project')
  })

  it('resolves a Claude tier alias to an authenticated model id', () => {
    expect(resolveModelAlias('sonnet', available)).toBe('claude-sonnet-4-5')
    expect(resolveModelAlias('Opus', available)).toBe('claude-opus-4-1')
  })

  it('returns undefined when the tier is not available, so the session model is used', () => {
    expect(resolveModelAlias('haiku', available)).toBeUndefined()
    expect(resolveModelAlias('sonnet', [{ id: 'gpt-oss:20b', provider: 'ollama' }])).toBeUndefined()
  })

  it('prefers an exact id over an id that merely contains the alias, and matches on the display name', () => {
    // The three model resolvers had diverged: this one matched by id substring only, so
    // `claude-opus-4-1` could resolve to `claude-opus-4-1-mini` by list order, and a
    // name-only match (`model: opus` against a provider id) never resolved.
    const models = [
      { id: 'claude-opus-4-1-mini', provider: 'anthropic' },
      { id: 'claude-opus-4-1', provider: 'anthropic' },
      { id: 'vendor/x-7', name: 'Claude Sonnet 4.5', provider: 'vendor' },
    ]
    expect(resolveModelAlias('claude-opus-4-1', models)).toBe('claude-opus-4-1')
    expect(resolveModelAlias('sonnet', models)).toBe('vendor/x-7')
  })

  it('treats inherit as the session model rather than a tier to look up', () => {
    expect(resolveModelAlias('inherit', available)).toBeUndefined()
  })
})

describe('preloaded skill symlink confinement', () => {
  it('refuses a skill directory that symlinks outside the skills root', () => {
    // Own temp root: fakeHome.path is only assigned inside the discoverAgents block,
    // so reusing it here would write the fixture into the repository.
    const base = mkdtempSync(join(tmpdir(), 'skill-link-'))
    const outside = join(base, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'SKILL.md'), 'ESCAPED_BODY')
    const skillsRoot = join(base, '.claude', 'skills')
    mkdirSync(skillsRoot, { recursive: true })
    symlinkSync(outside, join(skillsRoot, 'linked'))

    // The name passes the stem pattern; only resolving the link catches this.
    const prompt = withPreloadedSkills('Base.', ['linked'], [skillsRoot])
    expect(prompt).not.toContain('ESCAPED_BODY')
    expect(prompt).toContain('not found')
    rmSync(base, { recursive: true, force: true })
  })
})
