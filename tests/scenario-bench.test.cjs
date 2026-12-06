'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {BenchController}=require('../build/engine/bench/scenarioRunner.js');
const {VirtualBenchClock}=require('../build/engine/bench/clock.js');
const {FaultAdapter}=require('../build/engine/bench/faultAdapter.js');
const {validateScenario,scenarioSha256}=require('../build/engine/bench/scenario.js');

const scenarios=path.join(__dirname,'..','scenarios');
const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'winplay-bench-test-'));
function removeTemp(directory){const base=path.resolve(os.tmpdir())+path.sep,target=path.resolve(directory);if(!target.startsWith(base))throw new Error('refusing to remove a path outside the OS temp directory');fs.rmSync(target,{recursive:true,force:true})}
function fixture(overrides={}){return {schema:'winplay-bench/v1',id:'unit-fixture',seed:'fixed-seed',timeoutMs:1000,networkProfiles:[],receiverIdentitySets:[],steps:[],assertions:[],...overrides}}
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('all checked-in scenarios pass runtime validation and reject unknown identity/profile references',()=>{
  const files=fs.readdirSync(scenarios).filter(file=>file.endsWith('.json'));
  assert.ok(files.length>=8);
  for(const file of files)assert.doesNotThrow(()=>validateScenario(JSON.parse(fs.readFileSync(path.join(scenarios,file),'utf8'))),file);
  assert.throws(()=>validateScenario(fixture({steps:[{id:'bad-reference',when:{event:'run.started'},actions:[{type:'rotateNetwork',profileId:'missing'}]}]})),/unknown network profile/);
});

test('replay produces the same ordered event projection for a fixed seed',async()=>{
  const scenario=JSON.parse(fs.readFileSync(path.join(scenarios,'201-r4b-03-late-4301-after-cancel.json'),'utf8'));
  const run=async()=>{
    const controller=new BenchController({clock:new VirtualBenchClock()});controller.load(scenario);
    const evidence=await controller.runReplay({outputDir:temp(),enabledFlags:['test']});
    const events=fs.readFileSync(evidence.tracePath,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
    const manifestSha=JSON.parse(fs.readFileSync(evidence.manifestPath,'utf8')).scenarioSha256;
    const result={passed:evidence.passed,manifestSha,projection:events.map(({sequence,atMs,generation,name,transport,direction,messageId,result,attributes})=>({sequence,atMs,generation,name,transport,direction,messageId,result,attributes}))};
    removeTemp(evidence.directory);return result;
  };
  const first=await run(),second=await run();
  assert.equal(first.passed,true);assert.equal(second.passed,true);
  assert.deepEqual(first.projection,second.projection);
  assert.match(first.manifestSha,/^[a-f0-9]{64}$/);
});

test('current-generation steps follow the newest live generation',async()=>{
  const scenario=fixture({
    steps:[{id:'drop-current-generation-message',when:{event:'iap.link.ready',generation:'current'},actions:[{type:'drop',transport:'iap-rfcomm',count:1,generation:'current'}]}],
    assertions:[{type:'stepCompleted',stepId:'drop-current-generation-message'},{type:'eventCount',event:'iap.message.received',max:0,generation:2}],
    replay:[
      {afterMs:0,event:{name:'session.generation.started',generation:1}},
      {afterMs:10,event:{name:'session.generation.started',generation:2}},
      {afterMs:20,event:{name:'iap.link.ready',generation:2,transport:'iap-rfcomm'}},
      {afterMs:30,event:{name:'iap.message.received',generation:2,transport:'iap-rfcomm',direction:'in',messageId:17153}}
    ]
  });
  const controller=new BenchController({clock:new VirtualBenchClock()});controller.load(scenario);
  const evidence=await controller.runReplay({outputDir:temp(),generation:1});
  assert.equal(evidence.passed,true);
  removeTemp(evidence.directory);
});

test('RTSP message selectors match decoded method and path, not raw TCP chunks',async()=>{
  const adapter=new FaultAdapter(),seen=[];
  await adapter.install('drop-options',{type:'drop',transport:'rtsp-control',message:{protocol:'rtsp',id:'OPTIONS',path:'/command'},count:1,generation:1},1);
  const forward=(messageId,path,protocolMessage=true)=>adapter.intercept({transport:'rtsp-control',direction:'in',generation:1,messageId,path,protocolMessage},Buffer.from('rtsp'),()=>seen.push(messageId));
  assert.equal(await forward('SETUP','/command'),true);
  assert.equal(await forward('OPTIONS','/info'),true);
  assert.equal(await forward(undefined,undefined,false),true);
  assert.equal(await forward('OPTIONS','/command'),false);
  assert.deepEqual(seen,['SETUP','OPTIONS',undefined]);
  adapter.clear();
});

test('held old-generation data releases on a later generation event and does not hold the next generation',async()=>{
  const adapter=new FaultAdapter(),seen=[];
  await adapter.install('hold-old',{type:'hold',resource:'screen',releaseAfter:'iap.link.ready',generation:1},1);
  await adapter.install('hold-future',{type:'hold',resource:'screen',releaseAfter:'other.event',generation:3},3);
  await adapter.intercept({transport:'video-tcp',direction:'in',generation:1},Buffer.from('old'),data=>seen.push(data.toString()));
  await adapter.intercept({transport:'video-tcp',direction:'in',generation:3},Buffer.from('future'),data=>seen.push(data.toString()));
  assert.deepEqual(seen,[]);
  adapter.releaseOn('iap.link.ready',2);await flush();
  assert.deepEqual(seen,['old']);
  await adapter.intercept({transport:'video-tcp',direction:'in',generation:2},Buffer.from('new'),data=>seen.push(data.toString()));
  assert.deepEqual(seen,['old','new']);
  adapter.clear();
});

test('suppressAck applies only to acknowledgement frames and only for its configured count',async()=>{
  const adapter=new FaultAdapter(),seen=[];
  await adapter.install('acks-only',{type:'suppressAck',transport:'iap-rfcomm',count:1,generation:4},4);
  const forward=async(messageId)=>adapter.intercept({transport:'iap-rfcomm',direction:'out',generation:4,messageId},Buffer.from('packet'),()=>seen.push(messageId));
  assert.equal(await forward(0x4301),true);
  assert.equal(await forward('ack'),false);
  assert.equal(await forward('ack'),true);
  assert.deepEqual(seen,[0x4301,'ack']);
  adapter.clear();
});

test('evidence hashes private network and receiver identifiers',async()=>{
  const out=temp(),controller=new BenchController({clock:new VirtualBenchClock()});
  controller.load(fixture({networkProfiles:[{id:'n1',family:'ipv4',ssid:'raw-private-ssid',security:'wpa2',channel:36,bindingId:'raw-binding'}],receiverIdentitySets:[{id:'receiver-secret',name:'Receiver',model:'Model',manufacturer:'Maker',sourceVersion:'1.0'}]}));
  await controller.start({outputDir:out,generation:0});
  controller.publish({name:'fault.applied',generation:0,attributes:{ssid:'raw-private-ssid',bindingId:'raw-binding',identityId:'receiver-secret',address:'192.0.2.8',password:'raw-password'}});
  const evidence=await controller.complete();
  const trace=fs.readFileSync(evidence.tracePath,'utf8');
  for(const secret of ['raw-private-ssid','raw-binding','receiver-secret','192.0.2.8','raw-password'])assert.equal(trace.includes(secret),false,secret);
  assert.match(trace,/sha256:/);
  removeTemp(out);
});

test('scenario hash is independent of JSON object key order',()=>{
  const left=fixture();
  const reordered=JSON.parse('{"assertions":[],"steps":[],"receiverIdentitySets":[],"networkProfiles":[],"timeoutMs":1000,"seed":"fixed-seed","id":"unit-fixture","schema":"winplay-bench/v1"}');
  assert.equal(scenarioSha256(validateScenario(left)),scenarioSha256(validateScenario(reordered)));
});
