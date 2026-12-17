import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { contextDedupMode, DEDUP_ENV, dedupeContextFiles, MIN_UNIT_CHARS } from '../extensions/internal/context-dedup.ts'

type File = { path: string; content: string }

/** A section long enough to be worth a pointer. */
const section = (title: string, body = `Instructions for ${title}, written out at a length a pointer is worth replacing.`) => `## ${title}\n\n${body}\n`

const run = (files: File[], mode: 'off' | 'file' | 'section' = 'section', realpath: (file: string) => string = (file) => file) => dedupeContextFiles(files, mode, { realpath })

describe('dedupeContextFiles', () => {
  it('leaves everything as it was when off', () => {
    const files = [
      { path: '/a/AGENTS.md', content: section('One') },
      { path: '/a/b/AGENTS.md', content: section('One') },
    ]
    expect(run(files, 'off')).toEqual(files)
  })

  it('drops an earlier entry that is the same file as a later one under another name', () => {
    const real = (file: string) => (file === '/agent/AGENTS.md' ? '/home/AGENTS.md' : file)
    const files = [
      { path: '/agent/AGENTS.md', content: section('One') },
      { path: '/home/AGENTS.md', content: section('One') },
    ]
    expect(run(files, 'file', real)).toEqual([files[1]])
  })

  it('points an earlier copy of a whole file at its last copy', () => {
    const files = [
      { path: '/home/AGENTS.md', content: `${section('One')}\n${section('Two')}` },
      { path: '/home/p/AGENTS.md', content: 'Different.' },
      { path: '/home/p/s/AGENTS.md', content: `${section('One')}\n\n\n${section('Two')}   \n` },
    ]
    const [first, second, third] = run(files, 'file')
    expect(first).toEqual({ path: '/home/AGENTS.md', content: '[Omitted: same content as /home/p/s/AGENTS.md, later in this context.]' })
    expect(second).toEqual(files[1])
    expect(third).toEqual(files[2])
  })

  it('keeps repeated sections in their last copy and points the earlier ones at it', () => {
    const files = [
      { path: '/home/AGENTS.md', content: `# Global rules\n\n${section('1. Think first')}\n${section('2. Keep it simple')}\n${section('3. Home only')}` },
      { path: '/home/p/AGENTS.md', content: `# Project rules\n\n${section('1. Think first')}\n${section('2. Keep it simple')}\n${section('4. Project only')}` },
    ]
    const [home, project] = run(files)
    expect(project).toEqual(files[1])
    expect(home.content).toBe(`# Global rules\n\n[Sections "1. Think first", "2. Keep it simple" omitted: same text in /home/p/AGENTS.md, later in this context.]\n\n${section('3. Home only').trim()}`)
  })

  it('never lets an intermediate, different version of a section become the last word', () => {
    // general X, project X', source X: the source's X must still be read last, so the
    // general copy goes and the project's different version stays where it was.
    const x = section('Style', 'Use tabs everywhere, in every file of every kind you touch here, and convert the indentation of any file you edit that still uses something else.')
    const changed = section('Style', 'Use spaces everywhere, in every file of every kind you touch here, and convert the indentation of any file you edit that still uses something else.')
    const files = [
      { path: '/home/AGENTS.md', content: `${x}\n${section('Home')}` },
      { path: '/home/p/AGENTS.md', content: `${changed}\n${section('Project')}` },
      { path: '/home/p/s/AGENTS.md', content: `${x}\n${section('Source')}` },
    ]
    const [home, project, source] = run(files)
    expect(home.content).toBe(`[Section "Style" omitted: same text in /home/p/s/AGENTS.md, later in this context.]\n\n${section('Home').trim()}`)
    expect(project).toEqual(files[1])
    expect(source).toEqual(files[2])
  })

  it('replaces the paragraphs a later copy of the same section repeats, keeping the ones it changes', () => {
    const shared = 'This paragraph is the same in both files. It explains where the project keeps its design notes, how they are named, and which of them to read before changing the storage layer.'
    const files = [
      { path: '/home/AGENTS.md', content: `## Knowledge\n\n${shared}\n\nThe home version of this paragraph, which the project file words differently.\n` },
      { path: '/home/p/AGENTS.md', content: `## Knowledge\n\n${shared}\n\nThe project version of this paragraph, which differs from the home one.\n` },
    ]
    const [home, project] = run(files)
    expect(project).toEqual(files[1])
    expect(home.content).toBe('## Knowledge\n\n[Paragraph omitted: same text in this section of /home/p/AGENTS.md, later in this context.]\n\nThe home version of this paragraph, which the project file words differently.')
  })

  it('does not treat the same paragraph under different headings as a repeat', () => {
    const shared = 'Run the whole test suite before you push anything to the remote branch.'
    const files = [
      { path: '/a/AGENTS.md', content: `## Testing\n\n${shared}\n\nMore about testing that only this file says.\n` },
      { path: '/a/b/AGENTS.md', content: `## Releasing\n\n${shared}\n` },
    ]
    expect(run(files)).toEqual(files)
  })

  it('does not read headings or paragraph breaks inside fenced code', () => {
    const fenced = '```bash\n# not a heading\n\nnpm run check\nnpm run test:e2e\nbash scripts/e2e-smoke.sh\nnpx vitest run tests/e2e/subagent.test.ts --reporter verbose\n```'
    const files = [
      { path: '/a/AGENTS.md', content: `## Checks\n\n${fenced}\n\nOnly here: a note long enough to stay where it is in the file.\n` },
      { path: '/a/b/AGENTS.md', content: `## Checks\n\n${fenced}\n` },
    ]
    const [first] = run(files)
    expect(first.content).toBe('## Checks\n\n[Paragraph omitted: same text in this section of /a/b/AGENTS.md, later in this context.]\n\nOnly here: a note long enough to stay where it is in the file.')
  })

  it('leaves units too short for a pointer alone', () => {
    const files = [
      { path: '/a/AGENTS.md', content: '## Short\n\nBe brief.\n\n## Other\n\nSomething only the first file says, at some length here.' },
      { path: '/a/b/AGENTS.md', content: '## Short\n\nBe brief.\n' },
    ]
    expect('## Short\n\nBe brief.'.length).toBeLessThan(MIN_UNIT_CHARS)
    expect(run(files)).toEqual(files)
  })

  it('leaves pinned entries as they are and never shortens anything because of them', () => {
    const files = [
      { path: '/etc/managed/CLAUDE.md', content: section('Policy') },
      { path: '/a/AGENTS.md', content: section('Policy') },
      { path: '/a/b/AGENTS.md', content: section('Policy') },
    ]
    const result = dedupeContextFiles(files, 'section', { realpath: (file) => file, pinned: (file) => file.path.startsWith('/etc/') })
    expect(result[0]).toEqual(files[0])
    expect(result[1].content).toBe('[Omitted: same content as /a/b/AGENTS.md, later in this context.]')
    expect(result[2]).toEqual(files[2])
  })

  it('compares whole files only in file mode', () => {
    const files = [
      { path: '/a/AGENTS.md', content: `${section('One')}\n${section('Two')}` },
      { path: '/a/b/AGENTS.md', content: section('One') },
    ]
    expect(run(files, 'file')).toEqual(files)
  })

  it('leaves a file alone when nothing in it repeats', () => {
    const files = [
      { path: '/a/AGENTS.md', content: '## One\n\n\n\nText of one, long enough to count as a unit of its own here.   \n' },
      { path: '/a/b/AGENTS.md', content: section('Two') },
    ]
    expect(run(files)).toEqual(files)
  })
})

describe('contextDedupMode', () => {
  const settings = (value: unknown): string => {
    const file = join(mkdtempSync(join(tmpdir(), 'dedup-')), 'settings.json')
    writeFileSync(file, JSON.stringify({ piCode: { contextDedup: value } }))
    return file
  }

  it('defaults to section', () => {
    expect(contextDedupMode({}, '/nonexistent/settings.json')).toBe('section')
  })

  it("reads piCode.contextDedup from pi's settings", () => {
    expect(contextDedupMode({}, settings('off'))).toBe('off')
    expect(contextDedupMode({}, settings('file'))).toBe('file')
    expect(contextDedupMode({}, settings('nonsense'))).toBe('section')
  })

  it('lets the environment override the setting', () => {
    expect(contextDedupMode({ [DEDUP_ENV]: 'OFF' }, settings('section'))).toBe('off')
    expect(contextDedupMode({ [DEDUP_ENV]: 'bogus' }, settings('file'))).toBe('file')
  })
})
