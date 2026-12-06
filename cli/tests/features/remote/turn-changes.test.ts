import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseNumstat, snapshotTree, treeStats, TurnChanges, TURN_ID, type TurnChangeSummary } from '../../../src/features/remote/turn-changes.js'
import { ConversationTail } from '../../../src/term/app/remote/conversation.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function temp() { const dir = mkdtempSync(join(tmpdir(), 'evot-turn-test-')); dirs.push(dir); return dir }
function repo() {
  const dir = temp(), git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git('init', '-q'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n'); writeFileSync(join(dir, '.gitignore'), 'ignored.log\n')
  git('add', '.'); git('commit', '-qm', 'init')
  return { dir, git }
}

test('a run snapshot covers edits, new files and deletions without touching the index, refs or ignored files', async () => {
  const { dir, git } = repo()
  writeFileSync(join(dir, 'staged.txt'), 'kept staged\n'); git('add', 'staged.txt')
  const index = readFileSync(join(dir, '.git/index')), head = git('rev-parse', 'HEAD')
  const before = await snapshotTree(dir)
  writeFileSync(join(dir, 'a.txt'), 'one\n2\nthree\n')
  writeFileSync(join(dir, 'new.txt'), 'x\n')
  writeFileSync(join(dir, 'ignored.log'), 'noise\n')
  rmSync(join(dir, 'staged.txt'))
  const after = await snapshotTree(dir)
  expect(before && after && before.tree !== after.tree).toBe(true)
  expect(await treeStats(after!.root, before!.tree, after!.tree)).toEqual([
    { name: 'a.txt', added: 2, deleted: 1 }, { name: 'new.txt', added: 1, deleted: 0 }, { name: 'staged.txt', added: 0, deleted: 1 },
  ])
  expect(readFileSync(join(dir, '.git/index'))).toEqual(index)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('status', '--porcelain')).toContain('AD staged.txt') // still staged in the user's index
})

test('outside a Git work tree there is no snapshot, and an unborn repository still works', async () => {
  expect(await snapshotTree(temp())).toBeNull()
  const dir = temp(); execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'f.txt'), 'hi\n')
  expect((await snapshotTree(dir))?.tree).toMatch(/^[0-9a-f]{40,64}$/)
})

test('numstat parsing handles renames and binary files', () => {
  expect(parseNumstat('3\t1\ta.ts\0-\t-\timg.png\0' + '0\t0\t\0old.ts\0new.ts\0')).toEqual([
    { name: 'a.ts', added: 3, deleted: 1 }, { name: 'img.png', added: 0, deleted: 0, binary: true }, { name: 'old.ts → new.ts', added: 0, deleted: 0 },
  ])
})

test('one card per run with changes, reviewable by its id; unchanged runs and late starts get none', async () => {
  const { dir } = repo()
  const turns = new TurnChanges(), cards: TurnChangeSummary[] = []
  await turns.begin(dir)
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
  await turns.finish(dir, 'Add a line', card => cards.push(card))
  expect(cards).toHaveLength(1)
  expect(cards[0]).toMatchObject({ files: 1, added: 1, deleted: 0, list: [{ name: 'a.txt', added: 1, deleted: 0 }] })
  expect(cards[0]!.id).toMatch(TURN_ID)
  const review = await turns.review(cards[0]!.id)!
  expect(review).toMatchObject({ turn: 'Add a line', files: [{ name: 'a.txt', status: 'M', lines: { added: 1, deleted: 0 } }] })
  expect(review.files[0]!.unified).toContain('three')
  await turns.begin(dir); await turns.finish(dir, 'Nothing', card => cards.push(card))
  expect(cards).toHaveLength(1)
  expect(turns.review('zz-1')).toBeNull()

  // A start that misses its deadline must not be compared against at all.
  let release = () => {}
  let calls = 0
  const slow = new TurnChanges(() => ++calls === 1 ? new Promise(r => { release = () => r({ root: dir, tree: 'a' }) }) : Promise.resolve({ root: dir, tree: 'b' }),
    async () => [{ name: 'x', added: 1, deleted: 0 }], 10)
  await slow.begin(dir); release()
  const late: TurnChangeSummary[] = []
  await slow.finish(dir, 'late', card => late.push(card))
  expect(late).toEqual([])
})

test('an interrupted start still settles; the previous end is recorded before the next start', async () => {
  const order: string[] = []
  let n = 0
  const turns = new TurnChanges(async () => { const i = ++n; order.push(`snap${i}`); await Bun.sleep(5); return { root: '/r', tree: `t${i}` } },
    async (_root, from, to) => { order.push(`${from}..${to}`); return [{ name: 'f', added: 1, deleted: 0 }] })
  await turns.begin('/r')
  const ended = turns.finish('/r', 'one', () => {})
  await turns.begin('/r')
  await ended
  expect(order.slice(0, 3)).toEqual(['snap1', 'snap2', 'snap3'])
  expect(order).toContain('t1..t2')
})

test('the conversation tail attaches a run\'s changes to its footer row once they are known', () => {
  const tail = new ConversationTail()
  tail.append('user', 'fix the bug\nwith details')
  expect(tail.lastUserText).toBe('fix the bug with details')
  const footer = tail.append('footer', 'Ran for 3s')!
  const changes = { id: 'abc-1', files: 1, added: 2, deleted: 0, list: [{ name: 'a', added: 2, deleted: 0 }] }
  tail.attachChanges(footer, changes)
  expect(tail.messages.at(-1)).toEqual({ role: 'footer', text: 'Ran for 3s', changes })
  expect(tail.view(true).at(-1)?.changes).toEqual(changes)
})
