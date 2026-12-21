// Reproducible UI QA with a fresh local ledger, private browser and temporary project.
// Covers upload/search/download, conflict, trash/restore, pinning, settings, grant/revoke,
// empty submission, mobile overflow and a browser refresh. No installed profile is used.
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { storageEngine } from '../products/linxiq-computer/storage/sync.js'
import { storageHttp } from '../products/linxiq-computer/storage/http.js'
import { Storage } from '../../linxiq-remote/products/remote-server/dist/storage.js'

const ledger=new Storage(':memory:',()=>undefined)
const principal={owner:'demo',device:'test'}
const home=await mkdtemp(join(tmpdir(),'storage-ui-'))
const api=(op,data)=>ledger.execute(principal,op,data)
const abort=new AbortController()
const engine=await storageEngine({home,api,initial:await api('tree',{}),signal:abort.signal})
let opened,history=false
const http=await storageHttp({engine,api,openFolder:path=>{opened=path},history:()=>{history=true}})
let browser
try {
  const errors=[]
  assert.ok((await fetch(http.base)).ok)
  browser=await chromium.launch({headless:true})
  const page=await browser.newPage({viewport:{width:1200,height:820}})
  page.setDefaultTimeout(7000)
  page.on('pageerror',e=>errors.push(e.message))
  const click=name=>page.getByRole('button',{name,exact:true}).first().click()
  const see=text=>page.getByText(text,{exact:true}).first().waitFor()
  const shot=async name=>{
    const fit=await page.evaluate(()=>({width:innerWidth,content:document.documentElement.scrollWidth,
      add:document.getElementById('add').getBoundingClientRect().right}))
    console.log(name,fit)
    assert.ok(fit.content<=fit.width && fit.add<=fit.width)
    if(process.env.STORAGE_UI_SHOTS)await page.screenshot({path:join(process.env.STORAGE_UI_SHOTS,name+'.png'),fullPage:true})
  }
  await page.goto(http.open(),{waitUntil:'domcontentloaded'})
  await see('0 个文件')
  await click('打开目录')
  await click('添加文件');await see('请选择文件')
  await page.locator('#path').fill('小说/草稿/第一章.md')
  await page.locator('#upload').setInputFiles({name:'第一章.md',mimeType:'text/plain',buffer:Buffer.from('开场')})
  await click('添加文件')
  await see('小说/草稿/第一章.md')
  await click('常驻');await see('6 B · 已常驻')
  await click('取消常驻')
  const download=page.waitForEvent('download')
  await click('下载')
  assert.equal((await download).suggestedFilename(),'第一章.md')
  await page.locator('#search').fill('不存在')
  await see('0 个文件')
  await page.locator('#search').fill('')
  page.once('dialog',dialog=>dialog.accept('小说/草稿/第二章.md'))
  await click('移动');await see('小说/草稿/第二章.md')
  page.once('dialog',dialog=>dialog.accept())
  await click('移入回收站');await see('0 个文件')
  await click('回收站 · 30 天');await see('2 个文件')
  await click('恢复');await click('文件');await see('1 个文件')
  await click('添加文件');await see('2 个文件')
  await click('刷新')
  await page.locator('#folder').selectOption('小说/草稿/')
  await page.reload({waitUntil:'domcontentloaded'})
  await see('2 个文件')
  await shot('desktop')
  await page.locator('summary').first().click()
  await page.locator('#light').fill('3')
  await page.locator('#cache').fill('128')
  await page.locator('#projects input').first().check()
  await click('保存设置')
  await page.waitForFunction(()=>document.getElementById('cache').value==='128')
  await shot('settings')
  await click('历史公司资料')
  await page.locator('summary').first().click()
  await page.locator('summary').nth(1).click()
  await page.locator('#who').fill('Muse')
  await page.locator('#prefix').fill('草稿')
  await page.locator('#write').check()
  await click('生成短期授权')
  await page.getByText(/Muse · 小说\/草稿/).waitFor()
  await click('撤销')
  await page.getByRole('button',{name:'撤销'}).waitFor({state:'detached'})
  await page.setViewportSize({width:390,height:844})
  await shot('narrow')
  assert.equal(opened,engine.status().settings.root)
  assert.equal(history,true)
  assert.equal(engine.status().settings.cacheBytes,128*1024**2)
  assert.equal((await api('grants',{})).length,0)
  assert.deepEqual(errors,[])
  console.log('UI smoke passed')
} finally {
  await browser?.close()
  abort.abort()
  http.close()
  await engine.close()
  ledger.close()
  await rm(home,{recursive:true,force:true})
}
