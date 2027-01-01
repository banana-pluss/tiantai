// Optional headless smoke test with the same temporary Chrome profile across EXE restarts.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const fs=require('node:fs')
;(async()=>{
 const {base,password,profile,restart}=JSON.parse(fs.readFileSync(0,'utf8'))
 const context=await chromium.launchPersistentContext(profile,{channel:'chrome',headless:true})
 try{
  const page=await context.newPage()
  page.setDefaultTimeout(6000)
  await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort())
  // The offline account has no opponents. Render the otherwise hidden toolbar.
  await page.route(base+'/api/status?*',async route=>{
   const response=await route.fetch()
   const json=await response.json()
   if(json.duel)json.duel.rows=[{enemyId:'test',state:'ready',wins:8,trials:10,rate:80}]
   await route.fulfill({response,json})
  })
  await page.goto(base)
  await page.fill('#authUser','admin')
  await page.fill('#authPass',password)
  await page.click('#authSubmit')
  if(!restart)await page.click('[data-tab="territory"]')
  await page.waitForSelector('[data-tab="territory"].active')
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
