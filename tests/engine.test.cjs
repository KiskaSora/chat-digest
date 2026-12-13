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


const progressBody=source.split('// CD_PROGRESS_START')[1].split('// CD_PROGRESS_END')[0];
const P=vm.runInNewContext(progressBody+'\ncreateBookProgress(E);',{E});
const sampleHistory=()=>msg(140,2000);
test('checkpoint survives JSON roundtrip; only exact suffix is processed',()=>{
 const m=sampleHistory(),c=E.config({bookContext:32768}),p=P.workPlan(m,c,null,null);
 let s={v:1,mode:c.mode,draft:true,points:[]},offset=0;
 for(const chunk of p.chunks.slice(0,3)){offset+=chunk.length;s=P.addPoint(s,p.text,offset,'ledger '+offset);}
 const next=P.workPlan(m,c,JSON.parse(JSON.stringify(s)),null);
 assert.equal(next.offset,offset);assert.ok(next.steps<p.steps);assert.equal(next.chunks.join(''),p.text.slice(offset));
});
test('editing history rejects invalid checkpoints but preserves earlier prefix',()=>{
 const m=sampleHistory(),c=E.config({}),p=P.workPlan(m,c,null,null);
 let s={v:1,mode:c.mode,draft:true,points:[]},offset=0;
 for(const chunk of p.chunks.slice(0,3)){offset+=chunk.length;s=P.addPoint(s,p.text,offset,'ledger');}
 const mid=s.points[1].offset,edited=p.text.slice(0,mid+5)+'X'+p.text.slice(mid+6);
 assert.equal(P.validPoints(s,c.mode,edited).at(-1).offset,mid);
 m[0].text+=' edit';assert.equal(P.workPlan(m,c,s,null).offset,0);
});
test('append to a full book uses only new messages in one request',()=>{
 const m=sampleHistory(),c=E.config({}),text=P.linesFor(m).join('');
 const old={source:2,mode:'balanced',n:m.length,prologue:'start',last:'end',prefixHash:P.fingerprint(text,[text.length]).get(text.length)};
 const next=P.workPlan(m.concat(msg(10,500)),c,null,old);
 assert.equal(next.offset,text.length);assert.equal(next.steps,1);assert.equal(next.chunks[0],P.linesFor(m.concat(msg(10,500))).join('').slice(text.length));
 assert.equal(P.workPlan(m.concat(msg(10,500)),c,null,{...old,sampled:true}).offset,0);
 assert.equal(P.workPlan(m.concat(msg(10,500)),c,null,old,{force:true}).offset,0);
 assert.equal(P.workPlan(m.concat(msg(10,500)),c,null,{...old,prefixHash:undefined},{legacyMatch:true}).offset,text.length);
 assert.equal(P.workPlan(m.concat(msg(10,500)),c,null,{...old,prefixHash:undefined},{legacyMatch:false}).offset,0);
});
test('failed final stage needs one request; changed mode or restart uses full plan',()=>{
 const m=sampleHistory(),c=E.config({}),text=P.linesFor(m).join('');
 const s=P.addPoint({v:1,mode:c.mode,draft:true,points:[]},text,text.length,'complete ledger');
 const p=P.workPlan(m,c,s,null);
 assert.equal(p.steps,1);assert.equal(p.chunks[0],'');assert.equal(p.seed.ledger,'complete ledger');
 assert.equal(P.workPlan(m,c,s,null,{force:true}).offset,0);
 assert.equal(P.workPlan(m,E.config({bookMode:'literary'}),s,null).offset,0);
});
test('checkpoint storage bounded, expiry only applies to drafts',()=>{
 const text='a'.repeat(1000);let s={v:1,mode:'balanced',draft:true,points:[]};
 for(let i=1;i<=30;i++)s=P.addPoint(s,text,i*10,'ledger');
 assert.equal(s.points.length,12);assert.equal(s.points[0].offset,10);assert.equal(s.points.at(-1).offset,300);
 assert.ok(P.prune({...s,at:0},7*86400000));assert.ok(!P.prune({...s,draft:false,at:0},8*86400000));
});


test('compact settings markup has unique IDs and complete tab/setting targets',()=>{
 const body=source.split('// CD_SETTINGS_MARKUP_START')[1].split('// CD_SETTINGS_MARKUP_END')[0];
 const html=vm.runInNewContext(body+'\nsettingsMarkup();');
 const ids=Array.from(html.matchAll(/\bid="([^"]+)"/g),x=>x[1]);
 assert.equal(new Set(ids).size,ids.length);
 assert.equal(Array.from(html.matchAll(/data-cd-tab="/g)).length,4);
 assert.equal(Array.from(html.matchAll(/data-cd-panel="/g)).length,4);
 assert.equal(Array.from(html.matchAll(/data-cd-page="/g)).length,5);
 for(const x of html.matchAll(/aria-controls="([^"]+)"/g))assert.ok(ids.includes(x[1]));
 for(const id of ['cd_enabled','cd_auto','cd_autostale','cd_stale','cd_profile','cd_book_profile','cd_book_mode','cd_book_context','cd_rpm','cd_delay','cd_retries','cd_timeout','cd_book_steps','cd_samples','cd_chars','cd_tokens','cd_list','cd_all','cd_export','cd_import','cd_reset','cds_prompt','cds_selectors','cds_book_enabled','cds_book_auto','cds_away','cds_retention','cds_layout','cds_decor','cds_coverColors','cds_animation','cds_open_book','cds_reset_books','cds_stop_book'])assert.ok(ids.includes(id),id);
 assert.equal((source.match(/settings\.append\(panel\)/g)||[]).length,0);
});


const libraryBody=source.split('// CD_LIBRARY_START')[1].split('// CD_LIBRARY_END')[0];
const L=vm.runInNewContext(libraryBody+'\ncreateLibraryTools();');
const shelf=()=>Object.fromEntries(Array.from({length:27},(_,i)=>['a.png|chat'+i,{title:'Story '+i,subtitle:'note',cast:[{name:i===7?'Локи':'Тодзи'}],n:i,at:100+i,pinned:i%2===0}]));
test('library search, favorites, character, sorting and pagination',()=>{
 const rows=L.rows(shelf(),()=> 'Герой');
 assert.equal(L.select(rows).items.length,12);assert.equal(L.select(rows).pages,3);assert.equal(L.select(rows,{page:99}).page,2);assert.equal(L.select(rows,{query:'герой локи'}).total,1);assert.equal(L.select(rows,{filter:'pinned'}).total,14);assert.equal(L.select(rows,{avatar:'missing'}).total,0);assert.equal(L.select(rows,{sort:'largest'}).items[0].r.n,26);
});
test('book backup omits checkpoints and fingerprints; import never overwrites',()=>{
 const records=shelf();records['a.png|chat0'].signature='private';
 const packed=L.pack(records,1000);assert.equal(packed.books['a.png|chat0'].signature,undefined);assert.equal(packed.progress,undefined);
 const p=L.unpack(packed,r=>({title:r.title}),1234);assert.equal(p.books[0][1].source,0);assert.equal(p.books[0][1].retentionAt,1234);
 const target={'a.png|chat0':{title:'KEEP'}},result=L.merge(target,p,k=>k==='a.png|chat1');assert.equal(result.added,25);assert.equal(result.skipped,2);assert.equal(target['a.png|chat0'].title,'KEEP');
});
test('invalid file and malformed records are rejected',()=>{
 assert.throws(()=>L.unpack({app:'wrong'},x=>x));
 const p=L.unpack({app:'chat-digest-storybook',v:1,books:{'bad':{title:'x'},'a|b':null,'a|c':{title:'ok'}}},x=>x);assert.equal(p.invalid,2);assert.equal(p.books.length,1);assert.equal(L.validKey('a|b|c'),false);
});
test('library reader is isolated from chat generation and shelf is accessible',()=>{
 assert.ok(source.includes('if(v.archive||!current'));assert.ok(source.includes('if(archive)sbRender();else sbLoadView(sbView,c)'));assert.ok(source.includes('id="cds_library"'));assert.ok(source.includes('cd_library_menu'));
});
