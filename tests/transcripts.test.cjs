const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');

function loadPlugin() {
  const box = { module: {exports:{}}, require: name => name === 'obsidian'
    ? {Plugin:class {}, ItemView:class {}, PluginSettingTab:class {}, Notice:class {}, normalizePath:s=>s}
    : require(name), Buffer, console, setTimeout, clearTimeout, AbortController };
  const source=fs.readFileSync(path.join(__dirname,'..','main.js'),'utf8') + '\nmodule.exports.helpers={transcriptLines,readDshSessionHeader};';
  new Function('require','module','Buffer','setTimeout','clearTimeout','AbortController',source)
    (box.require,box.module,Buffer,setTimeout,clearTimeout,AbortController);
  return box.module.exports;
}
const Plugin = loadPlugin();
const {transcriptLines,readDshSessionHeader} = Plugin.helpers;
async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(require('node:os').tmpdir(),'skill-insight-test-'));
  t.after(()=>fsp.rm(root,{recursive:true,force:true}));
  return root;
}
async function lines(file,options) {
  const result=[];
  for await (const line of transcriptLines(file,options)) result.push(line);
  return result;
}
function plugin(root,files=[]) {
  const p = new Plugin();
  p.store={cards:[{skill_id:'demo'}],uses:[],changes:[],ingest:{version:8,everScanned:true,offsets:{}}};
  p.settings={transcripts:Object.fromEntries(['codex','claude','dsh'].map(a=>[a,{root:path.join(root,a),globalScan:false}]))};
  p.app={vault:{adapter:{getBasePath:()=>root}}};
  p.readClaudianRegistry=async()=>files.map(([provider,file])=>({provider,sessionFilePath:file}));
  p.persist=async()=>{};
  let id=0;
  p.eventId=()=>String(++id);
  return p;
}
const mention = text=>JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{text}]}});

test('UTF-8, CRLF, chunk boundaries, empty lines and incomplete tails keep exact byte offsets',async t=>{
  const root=await fixture(t), file=path.join(root,'utf8.jsonl');
  const first=JSON.stringify({text:'x'.repeat(65520)+'中文😀'});
  const completed=first+'\r\n\n'+JSON.stringify({text:'中文'})+'\n';
  await fsp.writeFile(file,completed+'{"unfinished":');
  const rows=await lines(file);
  assert.equal(rows.length,3);
  assert.equal(JSON.parse(rows[0].raw).text,'x'.repeat(65520)+'中文😀');
  assert.equal(rows.at(-1).end,Buffer.byteLength(completed));
  await fsp.appendFile(file,'true}\n');
  const tail=await lines(file,{start:rows.at(-1).end});
  assert.equal(tail.length,1);
  assert.equal(JSON.parse(tail[0].raw).unfinished,true);
  assert.equal(tail[0].end,(await fsp.stat(file)).size);
});

test('an unchanged JSONL is skipped and an appended line is collected once',async t=>{
  const root=await fixture(t), file=path.join(root,'sample.jsonl');
  await fsp.writeFile(file,mention('$demo 中文')+'\n');
  const p=plugin(root,[['codex',file]]);
  assert.equal((await p.collectTranscripts()).added,1);
  assert.equal(p.store.ingest.offsets[file],(await fsp.stat(file)).size);
  // A read would now fail if the checkpoint were beyond EOF and reset to zero.
  const originalStream=fs.createReadStream;
  let rereads=0;
  fs.createReadStream=(...args)=>{if(args[0]===file)rereads++;return originalStream(...args)};
  try {
    assert.equal((await p.collectTranscripts()).added,0);
    assert.equal(rereads,0);
  } finally {fs.createReadStream=originalStream}
  await fsp.appendFile(file,mention('$demo appended')+'\n');
  assert.equal((await p.collectTranscripts()).added,1);
  assert.equal(p.store.uses.length,2);
  assert.equal(p.store.ingest.offsets[file],(await fsp.stat(file)).size);
});

test('legacy EOF+1 checkpoints are repaired without rescanning existing data',async t=>{
  const root=await fixture(t), file=path.join(root,'legacy.jsonl');
  await fsp.writeFile(file,mention('$demo')+'\n');
  const p=plugin(root,[['codex',file]]);
  p.store.ingest.offsets[file]=(await fsp.stat(file)).size+1;
  const r=await p.collectTranscripts();
  assert.equal(r.added,0);
  assert.equal(p.store.ingest.offsets[file],(await fsp.stat(file)).size);
});

test('legacy checkpoints keep the first appended byte and incomplete tail',async t=>{
  const root=await fixture(t),file=path.join(root,'legacy-append.jsonl');
  const original=mention('$demo old')+'\n';
  const partial=mention('$demo new');
  await fsp.writeFile(file,original+partial);
  const p=plugin(root,[['codex',file]]);
  p.store.ingest.offsets[file]=Buffer.byteLength(original)+1;
  assert.equal((await p.collectTranscripts()).added,0);
  assert.equal(p.store.ingest.offsets[file],Buffer.byteLength(original));
  await fsp.appendFile(file,'\n');
  assert.equal((await p.collectTranscripts()).added,1);
  assert.equal(p.store.ingest.offsets[file],(await fsp.stat(file)).size);
});

test('concatenated zstd frames decode asynchronously, including a final line without LF',async t=>{
  const root=await fixture(t),file=path.join(root,'session.jsonl.zstd');
  const header={type:'session',id:'session-test',cwd:root};
  await fsp.writeFile(file,Buffer.concat([
    zlib.zstdCompressSync(JSON.stringify(header)+'\n'),
    zlib.zstdCompressSync(JSON.stringify({type:'user/message',data:{source:{kind:'user'},content:[{text:'/demo'}]}})),
  ]));
  const rows=await lines(file,{compressed:true});
  assert.equal(rows.length,2);
  assert.equal(JSON.parse(rows[0].raw).cwd,root);
  assert.equal((await readDshSessionHeader(file)).id,'session-test');
  const p=plugin(root,[['dsh',file]]);
  assert.equal((await p.collectTranscripts()).added,1);
  assert.equal((await p.collectTranscripts()).added,0);
  assert.equal(p.store.ingest.offsets[file],(await fsp.stat(file)).size);
});

test('line and decoded-byte limits reject large input instead of retaining it',async t=>{
  const root=await fixture(t),file=path.join(root,'large.zstd');
  await fsp.writeFile(file,zlib.zstdCompressSync('x'.repeat(300000)+'\n'));
  await assert.rejects(()=>lines(file,{compressed:true,maxLineBytes:1024}),/单行过大/);
  await assert.rejects(()=>lines(file,{compressed:true,maxBytes:1000}),/读取上限/);
});

test('frame boundaries tolerate magic bytes in raw blocks and skippable frames',async t=>{
  const root=await fixture(t),file=path.join(root,'framing.zstd');
  const raw=Buffer.from([0x28,0xb5,0x2f,0xfd,10]);
  const block=Buffer.alloc(3);block.writeUIntLE((raw.length<<3)|1,0,3);
  const rawFrame=Buffer.concat([Buffer.from([0x28,0xb5,0x2f,0xfd,0x20,raw.length]),block,raw]);
  const skip=Buffer.alloc(12);skip.writeUInt32LE(0x184d2a50,0);skip.writeUInt32LE(4,4);
  await fsp.writeFile(file,Buffer.concat([skip,rawFrame,zlib.zstdCompressSync('{}\n')]));
  const rows=await lines(file,{compressed:true});
  assert.equal(rows.length,2);
  assert.equal(rows[1].raw,'{}');
});

test('header discovery does not decode the rest of a session',async t=>{
  const root=await fixture(t),file=path.join(root,'header.zstd');
  const header=zlib.zstdCompressSync(JSON.stringify({type:'session',id:'header-only',cwd:root})+'\n');
  await fsp.writeFile(file,Buffer.concat([header,Buffer.from('damaged later frame')]));
  assert.equal((await readDshSessionHeader(file)).id,'header-only');
  await assert.rejects(()=>lines(file,{compressed:true}),/格式异常/);
});

test('bad compressed files retain their checkpoint and are reported',async t=>{
  const root=await fixture(t),file=path.join(root,'bad.zstd');
  await fsp.writeFile(file,'not a zstd frame');
  const p=plugin(root,[['dsh',file]]);
  const r=await p.collectTranscripts();
  assert.equal(r.added,0);
  assert.equal(p.store.ingest.offsets[file],undefined);
  assert.match(r.reports.join(' '),/读取异常/);
});

test('overlapping requests share one collection and unload cancels reads',async t=>{
  const root=await fixture(t),p=plugin(root);
  let calls=0;
  p.collectTranscriptsOnce=async signal=>{calls++;await new Promise(resolve=>setTimeout(resolve,10));return {signal}};
  const [a,b]=await Promise.all([p.collectTranscripts(),p.collectTranscripts()]);
  assert.equal(calls,1);
  assert.equal(a,b);
  const file=path.join(root,'abort.jsonl');
  await fsp.writeFile(file,'{}\n');
  const controller=new AbortController();controller.abort();
  await assert.rejects(()=>lines(file,{signal:controller.signal}),{name:'AbortError'});
  p.onunload();
  assert.equal(a.signal.aborted,true);
});
