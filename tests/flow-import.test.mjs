import assert from 'node:assert/strict'
import test from 'node:test'
import { importPlaywrightFlow } from '../products/linxiq-computer/flow-import.js'

const home = 'https://shop.example.test/orders'

test('import converts static navigation, locator operations and checks with 1-based references', () => {
  const draft = importPlaywrightFlow({ name: '查看订单', code: [
    'await page.goto("' + home + '");',
    'await page.getByRole("textbox", { name: "城市", exact: true }).nth(0).fill(params.city);',
    'await page.getByText("提交").click();',
    'await expect(page.getByText("已保存")).toBeVisible();',
  ].join('\n') })
  assert.equal(draft.converted, 4)
  assert.equal(draft.scripts, 0)
  assert.deepEqual(draft.flow.sites, ['shop.example.test'])
  assert.deepEqual(draft.flow.params, [{ name: 'city' }])
  assert.deepEqual(draft.flow.steps.slice(1), [
    { action: 'fill', target: { role: 'textbox', name: '城市', exact: true, nth: 1 }, text: '{{city}}' },
    { action: 'click', target: { text: '提交' }, irreversible: true },
    { action: 'wait', waitFor: { text: '已保存' } },
  ])
})

test('unmapped operations stay in source order and preserve lexical scope', () => {
  const fragment = 'const row = page.locator(".row");\nawait page.getByText("刷新").click();\nreturn await row.count();'
  const result = importPlaywrightFlow({ name: '查看结果', startUrl: home, code: 'async ({ page }) => {\n' + fragment + '\n}' })
  assert.equal(result.scripts, 1)
  assert.equal(result.flow.steps[1].engine, 'playwright')
  assert.ok(result.flow.steps[1].code.includes(fragment))
  assert.equal(result.flow.steps[1].irreversible, true)
})

test('import refuses credentials, sensitive fields and unapproved sites', () => {
  const input = code => importPlaywrightFlow({ name: '测试页', code, sites: ['shop.example.test'] })
  assert.throws(() => input('await page.getByText("查询").click()'), /startUrl/)
  assert.throws(() => input('await page.goto("https://else.example.test/")'), /not one of sites/)
  assert.throws(() => input('await page.getByLabel("验证码").fill("fixture")'), /本人接手/)
  assert.throws(() => input('await page.goto("https://Alex@shop.example.test/")'), /不带凭据/)
})
