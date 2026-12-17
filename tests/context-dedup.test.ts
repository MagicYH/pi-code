import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { attachmentText, contextDedupMode, contextReportEnabled, DEDUP_ENV, dedupeContextFiles, dedupeWithOutcomes, MIN_UNIT_CHARS, sectionReports, similarity, similarPairs } from '../extensions/internal/context-dedup.ts'
import { displayPath, fullReport, startupReport } from '../extensions/internal/context-report.ts'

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

  it('skips an earlier copy of a whole file, whatever it is called, keeping the last copy', () => {
    // A CLAUDE.md and an AGENTS.md are one kind of file: same text, one copy.
    const files = [
      { path: '/home/.claude/CLAUDE.md', content: `${section('One')}\n${section('Two')}` },
      { path: '/home/p/AGENTS.md', content: 'Different.' },
      { path: '/home/p/s/AGENTS.md', content: `\uFEFF${section('One')}\r\n\n\n${section('Two')}   \n` },
    ]
    const result = dedupeWithOutcomes(files, 'file', { realpath: (file) => file })
    expect(result.files).toEqual([files[1], files[2]])
    expect(result.outcomes[0]).toEqual({ path: '/home/.claude/CLAUDE.md', before: files[0].content.trim().length, after: 0, skipped: { reason: 'same-content', as: '/home/p/s/AGENTS.md' } })
  })

  it('treats runs of spaces outside code as one, and keeps indentation and code as written', () => {
    const prose = (gap: string) => `## Prose\n\nKeep${gap}every change small and${gap}explain why it is needed in the message.\n`
    expect(
      run(
        [
          { path: '/a/CLAUDE.md', content: prose('  ') },
          { path: '/a/b/AGENTS.md', content: prose(' \t ') },
        ],
        'file',
      ).map((file) => file.path),
    ).toEqual(['/a/b/AGENTS.md'])
    const code = (gap: string) => `## Code\n\n\`\`\`yaml\nkey:${gap}value that is long enough to be counted as a unit here\n\`\`\`\n`
    expect(
      run(
        [
          { path: '/a/CLAUDE.md', content: code('  ') },
          { path: '/a/b/AGENTS.md', content: code(' ') },
        ],
        'file',
      ),
    ).toHaveLength(2)
    const nested = (indent: string) => `## List\n\n- parent item that is long enough to count as text here\n${indent}- child item\n`
    expect(
      run(
        [
          { path: '/a/CLAUDE.md', content: nested('  ') },
          { path: '/a/b/AGENTS.md', content: nested('') },
        ],
        'file',
      ),
    ).toHaveLength(2)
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
    expect(result).toEqual([files[0], files[2]])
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

  it('turns the startup report off with piCode.contextReport', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dedup-')), 'settings.json')
    writeFileSync(file, JSON.stringify({ piCode: { contextReport: 'off' } }))
    expect(contextReportEnabled(file)).toBe(false)
    expect(contextReportEnabled('/nonexistent/settings.json')).toBe(true)
  })

  it('lets the environment override the setting', () => {
    expect(contextDedupMode({ [DEDUP_ENV]: 'OFF' }, settings('section'))).toBe('off')
    expect(contextDedupMode({ [DEDUP_ENV]: 'bogus' }, settings('file'))).toBe('file')
  })
})

describe('attachmentText', () => {
  const inContext = (files: File[]) => dedupeWithOutcomes(files, 'section', { realpath: (file) => file }).index

  it('points at a whole file already in context', () => {
    const index = inContext([{ path: '/repo/AGENTS.md', content: `${section('One')}\n${section('Two')}` }])
    expect(attachmentText({ path: '/repo/sub/CLAUDE.md', content: `${section('One')}\n${section('Two')}` }, index, 'section')).toBe('[Omitted: same content as /repo/AGENTS.md, already in this context.]')
  })

  it('points at whole sections already in context and attaches the rest', () => {
    const index = inContext([{ path: '/repo/AGENTS.md', content: `# Rules\n\n${section('One')}\n${section('Two')}` }])
    const rule = `${section('One')}\n${section('Only in the rule')}`
    expect(attachmentText({ path: '/repo/.claude/rules/api.md', content: rule }, index, 'section')).toBe(`[Section "One" omitted: same text in /repo/AGENTS.md, earlier in this context.]\n\n${section('Only in the rule').trim()}`)
    // Whole sections only, and only the whole file in file mode.
    expect(attachmentText({ path: '/repo/.claude/rules/api.md', content: rule }, index, 'file')).toBe(rule)
    expect(attachmentText({ path: '/repo/.claude/rules/api.md', content: rule }, index, 'off')).toBe(rule)
  })

  it('matches a rule that is one section of an AGENTS.md to that section', () => {
    // A lone ## heading is a section, not a title: it keeps its place in the heading path.
    const index = inContext([{ path: '/repo/AGENTS.md', content: `# Rules\n\n${section('One')}\n${section('Two')}` }])
    expect(attachmentText({ path: '/repo/.claude/rules/one.md', content: section('One') }, index, 'section')).toBe('[Section "One" omitted: same text in /repo/AGENTS.md, earlier in this context.]')
  })

  it('compares paragraphs never, since the copy in context comes first', () => {
    const shared = 'This paragraph is the same in both files. It explains where the project keeps its design notes and which of them to read before changing the storage layer.'
    const index = inContext([{ path: '/repo/AGENTS.md', content: `## Notes\n\n${shared}\n\nThe root version of the rest of this section, worded its own way.\n` }])
    const nested = `## Notes\n\n${shared}\n\nThe subdirectory version of the rest, which says something else here.\n`
    expect(attachmentText({ path: '/repo/sub/CLAUDE.md', content: nested }, index, 'section')).toBe(nested)
  })

  it('attaches the body as it is when nothing is in context yet', () => {
    expect(attachmentText({ path: '/repo/sub/CLAUDE.md', content: section('One') }, undefined, 'section')).toBe(section('One'))
  })
})

describe('similarity', () => {
  it('is the share of characters in lines both texts have, in order', () => {
    expect(similarity('a line\nanother line', 'a line\nanother line')).toBe(1)
    expect(similarity('aaaa\nbbbb', 'aaaa\ncccc')).toBe(0.5)
    expect(similarity('aaaa', 'bbbb')).toBe(0)
    // Whitespace that normalisation drops does not count as a difference.
    expect(similarity('x  y\n\n\nz', 'x y\nz   ')).toBe(1)
  })

  it('lists the pairs at least half alike, most alike first', () => {
    const files = [
      { path: '/a', content: 'one\ntwo\nthree\nfour' },
      { path: '/b', content: 'one\ntwo\nthree\nFOUR' },
      { path: '/c', content: 'one\ntwo\nthree\nfour' },
      { path: '/d', content: 'nothing alike at all here' },
    ]
    expect(similarPairs(files).map((pair) => `${pair.a}-${pair.b}`)).toEqual(['/a-/c', '/a-/b', '/b-/c'])
  })

  it('says for each section whether it is delivered elsewhere, repeated, similar or unique', () => {
    const files = [
      { path: '/home/AGENTS.md', content: `# Mine\n\n${section('Same')}\n${section('Changed', 'first line\nsecond line\nthird line only in home')}\n${section('Home only')}` },
      { path: '/home/p/AGENTS.md', content: `# Project\n\n${section('Same')}\n${section('Changed', 'first line\nsecond line\nthird line in project')}` },
    ]
    const [home, project] = sectionReports(files)
    expect(home.sections).toEqual([{ heading: 'Same', status: 'omitted', other: '/home/p/AGENTS.md' }, expect.objectContaining({ heading: 'Changed', status: 'similar', other: '/home/p/AGENTS.md', linesOnlyHere: 1 }), { heading: 'Home only', status: 'unique' }])
    expect(project.sections[0]).toEqual({ heading: 'Same', status: 'repeated', other: '/home/AGENTS.md' })
  })
})

describe('context report', () => {
  const home = '/home/me'
  const outcomes = [
    { path: '/home/me/.claude/CLAUDE.md', before: 3120, after: 0, skipped: { reason: 'same-content' as const, as: '/home/me/AGENTS.md' } },
    { path: '/home/me/AGENTS.md', before: 13982, after: 1240 },
    { path: '/home/me/Project/AGENTS.md', before: 9667, after: 9667 },
  ]
  const pairs = [{ a: '/home/me/AGENTS.md', b: '/home/me/Project/AGENTS.md', ratio: 0.9456 }]

  it('names files from home with ~', () => {
    expect(displayPath('/home/me/AGENTS.md', home)).toBe('~/AGENTS.md')
    expect(displayPath('/home/meow/AGENTS.md', home)).toBe('/home/meow/AGENTS.md')
  })

  it('lists each file with its size before and after, and the similar pairs', () => {
    expect(startupReport(outcomes, pairs, home, 'section')).toBe(
      [
        '3 context files, 26,769 → 10,907 chars after removing repeated text',
        '  ~/.claude/CLAUDE.md    3,120  skipped: same content as ~/AGENTS.md',
        '  ~/AGENTS.md           13,982 → 1,240',
        '  ~/Project/AGENTS.md    9,667',
        'Similar files (≥ 50%):',
        '  ~/AGENTS.md ↔ ~/Project/AGENTS.md  94.5%',
        'Details: /context-files',
      ].join('\n'),
    )
  })

  it('says when dedup is off, and lists sections in the full report', () => {
    const full = fullReport(
      outcomes,
      [],
      [
        {
          path: '/home/me/AGENTS.md',
          sections: [
            { heading: 'Same', status: 'omitted', other: '/home/me/Project/AGENTS.md' },
            { heading: 'Mine', status: 'unique' },
          ],
        },
      ],
      home,
      'off',
    )
    expect(full.split('\n')[0]).toBe('3 context files, 26,769 chars (repeated text is not removed: piCode.contextDedup is off)')
    expect(full).toContain('Sections:\n  ~/AGENTS.md\n    Same: same in ~/Project/AGENTS.md, delivered there\n    Mine: only here')
  })
})
