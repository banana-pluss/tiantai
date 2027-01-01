// Optional headless smoke test with the same temporary Chrome profile across EXE restarts.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const fs=require('node:fs')
;(async()=>{
 const {base,password,profile,restart,patrolled}=JSON.parse(fs.readFileSync(0,'utf8'))
 const context=await chromium.launchPersistentContext(profile,{channel:'chrome',headless:true})
 try{
  const page=await context.newPage()
  page.setDefaultTimeout(6000)
  await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort())
  await page.goto(base)
  await page.fill('#authUser','admin')
  await page.fill('#authPass',password)
  await page.click('#authSubmit')
  if(!restart)await page.click('[data-tab="territory"]')
  await page.waitForSelector('[data-tab="territory"].active')
  await page.locator('.enemy').filter({hasText:'快照对手'}).waitFor()
  assert.match(await page.locator('.enemy').filter({hasText:'ID 323'}).innerText(),/昵称未知.*ID 323/s)
  assert.match(await page.locator('.records .meter').first().innerText(),/80\.0%/)
  const search=page.getByRole('textbox',{name:'搜索对手 ID、昵称或地块'})
  await search.fill('快照对手')
  assert.equal(await page.locator('.enemy').count(),1)
  if(patrolled){
   await search.fill('市集')
   assert.match(await page.locator('.enemy').innerText(),/巡检对手.*开心小镇 · 市集/s)
  }
  await search.fill('')
  const order=page.locator('select[aria-label="排序方式"]')
  const size=page.locator('select[aria-label="每页条数"]')
  if(!restart){
   await order.selectOption('desc')
   await size.selectOption('30')
  }
  assert.equal(await order.inputValue(),'desc')
  assert.equal(await size.inputValue(),'30')
  console.log('PASS Windows browser page, account, sort and pagination settings')
 }finally{await context.close()}
})().catch(error=>{console.error(error);process.exitCode=1})
