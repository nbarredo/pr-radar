// The autofix skill PR Radar runs: `node --test tests/autofix.node.test.mjs`.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

test('AUTOFIX_COMMAND names this plugin\'s autofix skill, which takes the PR link', async () => {
  const register = await read('hooks/register.js')
  const command = register.match(/const AUTOFIX_COMMAND = '([^']+)'/)?.[1]
  const plugin = JSON.parse(await read('.claude-plugin/plugin.json')).name
  const skill = await read('skills/autofix/SKILL.md')
  const name = skill.match(/^---\n[\s\S]*?^name: (\S+)$/m)?.[1]
  assert.equal(command, `${plugin}:${name}`)
  assert.match(skill, /\$ARGUMENTS/)
  assert.doesNotMatch(skill, /with the Skill tool|review-comments/, 'it stands on its own, loading no other plugin\'s command')
  assert.match(skill, /EnterPlanMode/)
})
