import { describe, expect, test } from 'vitest'
import { diffSequences, diffText, type DiffLine, type Run } from '../src'

/** Rebuilds both sides from the runs: they must cover `a` and `b` in order. */
function check(a: readonly string[], b: readonly string[], runs: readonly Run[]): void {
  const oldSide: string[] = []
  const newSide: string[] = []
  for (const run of runs) {
    expect(run.length).toBeGreaterThan(0)
    if (run.kind !== 'ins') {
      expect(run.a).toBe(oldSide.length)
      oldSide.push(...a.slice(run.a, run.a + run.length))
    }
    if (run.kind !== 'del') {
      expect(run.b).toBe(newSide.length)
      newSide.push(...b.slice(run.b, run.b + run.length))
    }
    if (run.kind === 'same') {
      expect(a.slice(run.a, run.a + run.length)).toEqual(b.slice(run.b, run.b + run.length))
    }
  }
  expect(oldSide).toEqual(a)
  expect(newSide).toEqual(b)
}

const cost = (runs: readonly Run[]): number =>
  runs.filter((r) => r.kind !== 'same').reduce((sum, r) => sum + r.length, 0)

/** Small deterministic generator (tests must not depend on Math.random). */
function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}

describe('diffSequences', () => {
  test('finds the shortest edit for known cases', () => {
    const cases: [string, string, number][] = [
      ['', '', 0],
      ['abc', 'abc', 0],
      ['', 'abc', 3],
      ['abc', '', 3],
      ['abcabba', 'cbabac', 5],
      ['kitten', 'sitting', 5],
    ]
    for (const [a, b, expected] of cases) {
      const runs = diffSequences([...a], [...b], 1000)
      check([...a], [...b], runs)
      expect(cost(runs)).toBe(expected)
    }
  })

  test('covers both sides for random inputs', () => {
    const next = random(7)
    for (let i = 0; i < 300; i++) {
      const make = (): string[] =>
        Array.from({ length: Math.floor(next() * 12) }, () => 'abc'[Math.floor(next() * 3)] ?? 'a')
      const a = make()
      const b = make()
      check(a, b, diffSequences(a, b, 1000))
    }
  })

  test('falls back to one block above the cost limit', () => {
    const a = [...'xaaaay']
    const b = [...'xbbbby']
    const runs = diffSequences(a, b, 2)
    check(a, b, runs)
    expect(runs.map((r) => r.kind)).toEqual(['same', 'del', 'ins', 'same'])
  })
})

const show = (line: DiffLine): string =>
  line.kind === 'same'
    ? ` ${line.text}`
    : (line.kind === 'del' ? '-' : '+') +
      line.segments.map((s) => (s.kind === 'same' ? s.text : `[${s.text}]`)).join('')

describe('diffText', () => {
  test('marks the changed characters of a changed line, with context around it', () => {
    const before = ['1', '2', '3', '4', '<p>こんにちは</p>', '6', '7', '8', '9'].join('\n')
    const after = before.replace('こんにちは', 'こんばんは')
    const hunks = diffText(before, after)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.oldStart).toBe(2)
    expect(hunks[0]?.newStart).toBe(2)
    expect(hunks[0]?.lines.map(show)).toEqual([
      ' 2',
      ' 3',
      ' 4',
      '-<p>こん[にち]は</p>',
      '+<p>こん[ばん]は</p>',
      ' 6',
      ' 7',
      ' 8',
    ])
  })

  test('keeps surrogate pairs whole', () => {
    const hunks = diffText('a👍b', 'a👎b')
    expect(hunks[0]?.lines.map(show)).toEqual(['-a[👍]b', '+a[👎]b'])
  })

  test('lists added and removed lines, and separates far apart changes', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${String(i + 1)}`)
    const after = [...lines.slice(0, 2), 'new', ...lines.slice(2, 17), ...lines.slice(18)]
    const hunks = diffText(lines.join('\n'), after.join('\n'), { context: 1 })
    expect(hunks.map((h) => [h.oldStart, h.newStart, h.lines.map(show)])).toEqual([
      [2, 2, [' line 2', '+[new]', ' line 3']],
      [17, 18, [' line 17', '-[line 18]', ' line 19']],
    ])
  })

  test('reports a change of line terminator', () => {
    const hunks = diffText('a\nb\n', 'a\r\nb\n')
    expect(hunks[0]?.lines.map(show)).toEqual(['-a', '+a', ' b'])
  })

  test('has no hunks for equal texts', () => {
    expect(diffText('same\n', 'same\n')).toEqual([])
  })

  test('stays fast on a large document with a small change', () => {
    const lines = Array.from({ length: 30000 }, (_, i) => `<div class="row">${String(i)}</div>`)
    const before = lines.join('\n')
    const after = before.replace('>15000<', '>15000 changed<')
    const started = performance.now()
    const hunks = diffText(before, after)
    expect(performance.now() - started).toBeLessThan(1000)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.lines.filter((l) => l.kind !== 'same')).toHaveLength(2)
  })
})
