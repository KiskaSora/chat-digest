// Run: node --test tests/engine.test.cjs
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../index.js'),'utf8');
const body=source.split('// CD_ENGINE_START')[1].split('// CD_ENGINE_END')[0];
const E=vm.runInNewContext(body+'\ncreateDigestEngine();');
const msg=(n,size)=>Array.from({length:n},(_,i)=>({name:'Герой',text:('Событие '+i+' ').repeat(size).slice(0,size)}));
test('index.js parses',()=>new vm.Script(source));
test('one direct request for fitting history',()=>assert.equal(E.plan(msg(140,90),E.config({})).steps,1));
test('full history preserved in chunks, larger context cuts steps',()=>{
 const m=msg(140,2000),a=E.plan(m,E.config({bookContext:32768})),b=E.plan(m,E.config({bookContext:131072}));
 assert.equal(a.chunks.join(''),m.map((v,i)=>'['+(i+1)+'] '+v.name+': '+v.text+'\n').join(''));
 assert.ok(b.steps<a.steps);assert.ok(a.chunks.every(c=>E.tokens(c)<=a.budget));
});
test('express bounded and marked; last message present',()=>{
 const m=msg(140,2000);m[139].text+=' LAST_MARK';
 const p=E.plan(m,E.config({bookContext:8192,bookMode:'express'}));
 assert.equal(p.steps,1);assert.equal(p.sampled,true);assert.ok(p.chunks[0].includes('LAST_MARK'));assert.ok(E.tokens(p.chunks[0])<=p.budget);
});
test('long unicode message stays intact',()=>assert.equal(E.split(['🦊'.repeat(9000)],500).join(''),'🦊'.repeat(9000)));
test('step guard and nested 429; auth never retried',()=>{
 assert.ok(E.plan(msg(140,2000),E.config({bookContext:8192,bookMaxSteps:1})).over);
 assert.equal(E.errorInfo(new Error('API request failed',{cause:{status:429,headers:{'retry-after':'17'}}}),0).retryMs,17000);
 assert.equal(E.errorInfo({status:401}).transient,false);
});
function mock(){let t=0;return {now:()=>t,wait:async ms=>{t+=ms;},controller:()=>new AbortController(),setTimer:()=>0,clearTimer:()=>{}};}
test('single queue, sliding 5 RPM across mixed jobs',async()=>{
 const d=mock(),s=E.scheduler(d),starts=[];let active=0,peak=0;
 await Promise.all(Array.from({length:6},()=>s.run(async()=>{starts.push(d.now());active++;peak=Math.max(peak,active);await Promise.resolve();active--;},{settings:()=>({rpm:5,delayMs:0,aiRetries:0})})));
 assert.equal(peak,1);assert.ok(starts[5]>=60000);
});
test('429 retry honors cooldown, 401 fails immediately',async()=>{
 const d=mock(),s=E.scheduler(d);let calls=0;
 await s.run(async()=>{if(++calls===1)throw {status:429};return 'ok';},{settings:()=>({rpm:0,delayMs:0,aiRetries:1})});
 assert.equal(calls,2);assert.ok(d.now()>=60000);
 calls=0;await assert.rejects(s.run(async()=>{calls++;throw {status:401};},{settings:()=>({rpm:0,delayMs:0,aiRetries:2})}),/401/);assert.equal(calls,1);
});
test('queued cancellation does not call API',async()=>{
 const d=mock(),s=E.scheduler(d),c=new AbortController();let calls=0;c.abort();
 await assert.rejects(s.run(async()=>{calls++;},{signal:c.signal,settings:()=>({})}),/остановлен/);assert.equal(calls,0);
});
