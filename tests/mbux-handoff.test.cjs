'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {CpStack}=require('../build/engine/protocol/cpStack');
const {encodeBplist,decodeBplist}=require('../build/engine/protocol/bplist');
const {parseMessages}=require('../build/engine/protocol/rtspMessage');

function eventSession({screen=null}={}){
 const writes=[];
 return {
  writes,
  session:{
   recordResponseSent:true,eventCseq:0,pendingEvents:[],pendingChangeModesCseq:null,
   eventSock:{write:data=>writes.push(Buffer.from(data))},eventCipher:{encrypt:data=>Buffer.from(data)},
   pairVerify:{sharedSecret:Buffer.alloc(32,7)},audioMeta:[{type:100}],screen,
   screenOwnedByAccessory:false,screenTornDown:false,screenSuspendedByHost:false,
   mainStreamReady:true,closed:false,ended:false,endRequested:false
  }
 };
}

function eventRequest(buffer){const {messages,rest}=parseMessages(buffer);assert.equal(rest.length,0);assert.equal(messages.length,1);return messages[0]}

test('MBUX take-main-screen sends resource 1 take=1 and validates its correlated bplist response',()=>{
 const stack=new CpStack({mfi:{}}),h=eventSession(),events=[];stack._liveSession=h.session;stack.on('test-bench-event',event=>events.push(event));
 assert.equal(stack.takeMainScreen(),true);assert.equal(h.session.pendingChangeModesCseq,1);
 const request=eventRequest(h.writes[0]),body=decodeBplist(request.body);
 assert.equal(request.method,'POST');assert.equal(request.path,'/command');assert.equal(request.headers.cseq,'1');
 assert.equal(body.type,'changeModes');assert.deepEqual(body.params.resources,[{resourceID:1,transferType:1,transferPriority:500,takeConstraint:500,borrowConstraint:500}]);
 stack._onEventMessage(h.session,{method:'RTSP/1.0',path:'200',protocol:'OK',headers:{cseq:'1'},body:encodeBplist({status:0,params:{resources:[{resourceID:1,entity:2,permanentEntity:2}]}})});
 assert.equal(h.session.pendingChangeModesCseq,null);assert.equal(h.session.screenOwnedByAccessory,true);
 assert.deepEqual(events.at(-1),{code:'main-screen-change-modes-result',ok:true,cseq:1,detail:'主屏归属已确认 entity=2 / permanentEntity=2'});
});

test('MBUX changeModes rejects a missing response body or incorrect screen owner',()=>{
 for(const body of [Buffer.alloc(0),encodeBplist({status:0,params:{resources:[{resourceID:1,entity:1,permanentEntity:1}]}})]){
  const stack=new CpStack({mfi:{}}),h=eventSession(),events=[];stack._liveSession=h.session;stack.on('test-bench-event',event=>events.push(event));
  stack.takeMainScreen();stack._onEventMessage(h.session,{method:'RTSP/1.0',path:'200',protocol:'OK',headers:{cseq:'1'},body});
  assert.equal(events.at(-1).code,'main-screen-change-modes-result');assert.equal(events.at(-1).ok,false);assert.equal(h.session.screenOwnedByAccessory,false);
 }
});

test('strict MBUX requestUI waits for type-110 TEARDOWN and keeps audio streams alive',()=>{
 let stopped=0;const fakeScreen={stop(){stopped++}},stack=new CpStack({mfi:{}}),h=eventSession({screen:fakeScreen}),events=[];h.session.screenOwnedByAccessory=true;
 stack._liveSession=h.session;stack.on('test-bench-event',event=>events.push(event));
 assert.equal(stack.requestCarPlayUi(true),false);assert.equal(h.writes.length,0);
 stack._handleTeardown({method:'TEARDOWN',path:'/session',protocol:'RTSP/1.0',headers:{},body:encodeBplist({streams:[{type:110}]})},h.session);
 assert.equal(stopped,1);assert.equal(h.session.screen,null);assert.equal(h.session.mainStreamReady,false);assert.equal(h.session.screenTornDown,true);assert.equal(h.session.screenSuspendedByHost,true);
 assert.deepEqual(h.session.audioMeta,[{type:100}]);assert.equal(stack.requestCarPlayUi(true),true);
 const request=eventRequest(h.writes[0]);assert.deepEqual(decodeBplist(request.body),{type:'requestUI'});
 assert.equal(h.session.screenSuspendedByHost,false);
 assert.equal(events.at(-1).code,'main-screen-request-ui-result');assert.equal(events.at(-1).ok,true);
});

test('modesChanged reports screen ownership and a resumed SETUP needs no second RECORD',async()=>{
 const stack=new CpStack({mfi:{},hevc:false}),h=eventSession(),events=[];stack.on('test-bench-event',event=>events.push(event));
 stack._handleCommand({method:'POST',path:'/command',protocol:'RTSP/1.0',headers:{},body:encodeBplist({type:'modesChanged',params:{resources:[{resourceID:1,entity:2}]}})},h.session);
 assert.deepEqual(events[0],{code:'main-screen-mode-2',screen:2});
 h.session.screenTornDown=true;
 const response=await stack._handleSetup({method:'SETUP',path:'/stream',protocol:'RTSP/1.0',headers:{},body:encodeBplist({streams:[{type:110,streamConnectionID:41}]})},h.session);
 const body=decodeBplist(response.body);
 assert.equal(body.streams[0].type,110);assert.ok(body.streams[0].dataPort>0);assert.equal(h.session.recordResponseSent,true);
 assert.equal(h.session.screenTornDown,false);assert.ok(h.session.screen);
 assert.ok(events.some(event=>event.code==='main-screen-setup'&&event.recordAlreadyEstablished===true));
 h.session.screen.stop();stack.stop();
});
