import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHistory, MAX_HISTORY } from '../src/history.mjs'
import { ROUTE, PIN } from './mock.mjs'
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'magpie-dubias-history-'))
  t.after(()=>rm(dir,{force:true,recursive:true,maxRetries:5}))
  return {dir,file:join(dir,'reports-1025.json')}
}
function row(i){
  return { id:randomUUID(), started: Date.now()-i*10000-100,finished:Date.now()-i*10000,
    route:ROUTE, mode:'thread', desktopBuild:'26.1218.51550', expected:'gpt-6.3-astra', effort:'low', group:false, pinned:true,accountRef:'aabbccddeeff0011',
    status:'different',title:'有差异',rank:26,calibrated:true,used:3,
    candidates:[{model:'gpt-5.4',rank:1,probability:.9999},{model:'gpt-6.3-astra',rank:26,probability:.0001}],
    rows:[{state:'complete',valid:true,trace:{pinOK:true,account:1}}],warnings:[],bank:{date:'2026-12-22',models:89}}
}
test('100 most recent reports retain timestamps and a low ranked declared model across restarts, never raw samples',async t=>{
  const {dir,file}=await fixture(t)
  const db=await openHistory(dir,1025)
  const records=Array.from({length:MAX_HISTORY+1},(_,i)=>row(i))
  const r=structuredClone(records[0])
  r.pin=PIN;r.headers={authorization:'secret'};r.prompt='secret';r.bank.entry='private';r.candidates[0].text='secret'
  r.rows[0].transportSessionId='secret';r.rows[0].text='secret';r.rows[0].trace.accountTag='secret'
  assert.ok(await db.persist([r,...records.slice(1)]))
  const raw=await readFile(file,'utf8')
  assert.ok(!raw.includes(PIN))
  assert.doesNotMatch(raw,/secret|private|accountTag|headers|prompt|transportSessionId/)
  assert.deepEqual((await openHistory(dir,1025)).state.history,records.slice(0,100))
  assert.equal((await openHistory(dir,1026)).state.history.length,0)
  assert.deepEqual(await readdir(dir),['reports-1025.json'])
  assert.ok(await db.persist([]))
  assert.deepEqual(await readdir(dir),[])
})
test('invalid local history is preserved until explicitly cleared, then can be saved again', async t=>{
  const {dir,file}=await fixture(t)
  await writeFile(file,'corrupt')
  const db=await openHistory(dir,1025)
  assert.match(db.state.historyWarning,/无法读取/)
  assert.equal(await db.persist([row(0)]),false)
  assert.equal(await readFile(file,'utf8'),'corrupt')
  assert.ok(await db.persist([]))
  assert.ok(await db.persist([row(0)]))
  assert.equal(db.state.historyWarning,'')
})
test('a failed write preserves the previous good report',async t=>{
  const {dir,file}=await fixture(t)
  const db=await openHistory(dir,1025)
  const first=row(1)
  assert.ok(await db.persist([first]))
  assert.equal(await db.persist([{...row(0),accountRef:PIN}]),false)
  assert.equal(await db.persist([{...row(0),desktopBuild:'26.x'}]),false)
  assert.match(db.state.historyWarning,/未能保存/)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).reports,[first])
})
test('legacy exec reports still load and persist while other modes are rejected',async t=>{
  const {dir,file}=await fixture(t)
  const legacy={...row(0),mode:'exec',route:'group/100',group:true,pinned:false,desktopBuild:undefined}
  delete legacy.desktopBuild
  delete legacy.accountRef
  const live={...row(1),mode:'thread',route:'group/100',group:true,pinned:false,desktopBuild:undefined}
  delete live.desktopBuild
  delete live.accountRef
  await writeFile(file,JSON.stringify({schema:1,reports:[legacy,live]}))
  const db=await openHistory(dir,1025)
  assert.equal(db.state.historyWarning,'')
  assert.deepEqual(db.state.history.map(r=>r.mode),['exec','thread'])
  assert.equal(db.state.history[0].route,'group/100')
  assert.equal(db.state.history[0].group,true)
  assert.ok(await db.persist([legacy]))
  assert.equal(JSON.parse(await readFile(file,'utf8')).reports[0].mode,'exec')
  await writeFile(file,JSON.stringify({schema:1,reports:[{...row(0),mode:'api'}]}))
  const broken=await openHistory(dir,1025)
  assert.match(broken.state.historyWarning,/无法读取/)
  assert.deepEqual(broken.state.history,[])
})
test('concurrent persist calls are serialized so the last write wins cleanly',async t=>{
  const {dir,file}=await fixture(t)
  const db=await openHistory(dir,1025)
  const first={...row(0),title:'first'}
  const second={...row(1),title:'second'}
  const [a,b]=await Promise.all([db.persist([first]),db.persist([second])])
  assert.equal(a,true)
  assert.equal(b,true)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).reports,[second])
  assert.deepEqual(await readdir(dir),['reports-1025.json'])
})
