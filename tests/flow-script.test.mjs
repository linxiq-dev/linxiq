import test from 'node:test'
import assert from 'node:assert/strict'
import { flowScriptPlan, pageScriptSource, runPlaywrightScript } from '../products/linxiq-browser/src/flow-script.js'
import { checkFlow } from '../products/linxiq-browser/src/flow.js'

test('script steps admit a read-only return expression and no writes, I/O, indirect methods or arbitrary code', () => {
  for (const code of [
    'return require("node:fs")', 'return await page.goto("https://example.test/")',
    'return await page.getByText("提交").click()', 'return await page.locator("input").inputValue()',
    'return await page["title"]()', 'function x() { return 1 }; return x()',
    'return await page.getByRole("button", { get name() { return "x" } }).count()',
  ]) assert.throws(() => flowScriptPlan('playwright', code), /只能读取/)
  for (const code of [
    'return document.cookie', 'return document.querySelector("input").value',
    'return document.querySelector("div").innerHTML', 'return fetch("https://example.test/")',
  ]) assert.throws(() => flowScriptPlan('page', code), /只能读取/)
  const definition = { name: '读取摘要', sites: ['example.test'], steps: [{ action: 'open', url: 'https://example.test/' },
    { action: 'script', engine: 'page', code: 'return document.title', expect: { text: '摘要' } }] }
  assert.equal(checkFlow(definition).steps[1].engine, 'page')
  assert.match(pageScriptSource(flowScriptPlan('page', 'return document.querySelector(".order")?.textContent')), /querySelector\(".order"\)/)
})

test('approved Playwright read plans use only the exact locator and check the current site', async () => {
  const calls = []
  const page = { url: () => 'https://example.test/?fixture=redacted', getByRole: (role, options) => {
    calls.push({ role, options }); return { count: async () => 3 }
  } }
  const ast = flowScriptPlan('playwright', 'return [await page.url(), 2 * await page.getByRole("row", {name: "条目", exact: true}).count()]')
  const result = await runPlaywrightScript(page, ast, url => assert.equal(new URL(url).hostname, 'example.test'), 1000)
  assert.deepEqual(result, ['https://example.test/', 6])
  assert.deepEqual(calls, [{ role: 'row', options: { name: '条目', exact: true } }])
})
