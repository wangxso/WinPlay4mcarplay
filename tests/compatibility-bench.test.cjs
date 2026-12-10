'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Duplex}=require('node:stream');
const {createTestBenchPlan}=require('../build/engine/testBench');
const {loadVehicleProfiles,listVehicleProfiles}=require('../build/engine/vehicleProfiles');
const {buildInfoPlist,MAIN_UUID}=require('../build/engine/protocol/getInfo');
const {parseHidReportDescriptor,mapNormalizedTouch}=require('../build/engine/protocol/hid');
const {encodeBplist}=require('../build/engine/protocol/bplist');
const {CpStack,setupEnabledFeatures}=require('../build/engine/protocol/cpStack');
const {IapLink,Accessory,marker,packet,csm,param,fields,identification}=require('../build/engine/iap');

function infoConfig(plan){
 const display=plan.airplayVideo||plan.display||{width:1280,height:720};const identity=plan.infoIdentity||plan.identity;
 return {
  sourceVersion:identity.sourceVersion,deviceName:plan.identity.name,deviceModel:identity.model,
  manufacturer:identity.manufacturer,keepAliveSendStatsAsBody:plan.keepAliveSendStatsAsBody,deviceId:'02:00:00:00:00:01',btMac:'02:00:00:00:00:02',
  hevc:false,h264:true,main:{widthPixels:display.width,heightPixels:display.height,fps:display.fps||60,widthPhysicalMm:display.widthPhysicalMm,heightPhysicalMm:display.heightPhysicalMm},port:17000,
  entertainmentSampleRate:48000,disableAudioOutput:plan.disableAudioOutput,mfi:{},oemLabel:plan.identity.manufacturer,
  icons:[],rightHandDrive:false,vehicleProfile:plan.vehicleProfile
 };
}

function iapHarness(){
 const writes=[];
 const stream=new Duplex({read(){},write(b,_encoding,callback){writes.push(Buffer.from(b));callback()}});
 const link=new IapLink(stream);
 link.feed(marker);
 link.feed(packet(128,50,99,0,Buffer.from([1,30,255,255,15,160,1,244,4,3,10,0,1,12,1,2])));
 link.feed(packet(64,50,99,0));
 let sequence=50;
 return {link,writes,feed:(id,params=[])=>link.feed(packet(64,++sequence,99,10,csm(id,params)))};
}

function accessoryIdentity(plan){
 const bytes=identification({serial:'TEST',btMac:'02:00:00:00:00:01',ssid:'TEST-NETWORK',receiverName:plan.identity.name,receiverModel:plan.identity.model,receiverManufacturer:plan.identity.manufacturer,receiverSourceVersion:plan.identity.sourceVersion,accessoryVersion:plan.identity.accessoryVersion});
 const params=fields(bytes.subarray(6));
 return [0,1,2,4].map(id=>params.get(id).toString().replace(/\0.*$/s,''));
}

test('bench profiles expose the reported CarLetter, VW3161 and wide display identities',()=>{
 const carletter=createTestBenchPlan('carletter-mrkkoo');
 assert.deepEqual(carletter.display,{width:1200,height:1672,widthPhysicalMm:216,heightPhysicalMm:301});
 assert.deepEqual(accessoryIdentity(carletter),['Interface TSL_9859','CarPlay','CarLetter','1.0']);
 const carInfo=buildInfoPlist(infoConfig(carletter));
 assert.equal(carInfo.sourceVersion,'475.8.2');assert.equal(carInfo.model,'CarPlay');assert.equal(carInfo.manufacturer,'CarLetter');
 assert.deepEqual([carInfo.displays[0].widthPixels,carInfo.displays[0].heightPixels],[1200,1672]);assert.equal('audioFormats' in carInfo,false);
 const vw=createTestBenchPlan('vw3161-mfi');
 assert.deepEqual(accessoryIdentity(vw),['Volkswagen ID','VW3161','Volkswagen','1.3.0']);
 assert.equal(createTestBenchPlan('vw3161-mfi',{mfi32SilentSeen:true}).mfiMode,'expect-20');
 const wide=createTestBenchPlan('wide-2560x1200');
 assert.deepEqual([buildInfoPlist(infoConfig(wide)).displays[0].widthPixels,buildInfoPlist(infoConfig(wide)).displays[0].heightPixels],[2560,1200]);
 assert.equal(createTestBenchPlan('off').identity.name,'WinPlay');
});

test('Chery #149 keeps its three geometry spaces independent',()=>{
 const plan=createTestBenchPlan('chery-149');
 assert.deepEqual(plan.sourceCanvas,{width:1920,height:720});
 assert.deepEqual(plan.airplayVideo,{width:1280,height:720,fps:30,widthPhysicalMm:243,heightPhysicalMm:91});
 assert.deepEqual(plan.receiverCanvas,{width:1920,height:720,stretch:true});
 assert.equal(plan.omitMainViewArea,true);assert.equal(plan.omitSetupViewAreas,true);
 assert.deepEqual(accessoryIdentity(plan),['WinPlay','WinPlay','Roylyl','1.3.0']);
 const info=buildInfoPlist(infoConfig(plan)),display=info.displays[0],baseline=buildInfoPlist(infoConfig(createTestBenchPlan('off')));
 assert.deepEqual([info.name,info.model,info.manufacturer,info.sourceVersion],['WinPlay','Tiggo','CHERY','320.17.7']);
 assert.equal(info.displays.length,1);assert.equal(display.uuid,MAIN_UUID);
 assert.deepEqual([display.widthPixels,display.heightPixels,display.maxFPS,display.widthPhysical,display.heightPhysical],[1280,720,30,243,91]);
 assert.equal('viewAreas' in display,false);assert.equal('initialViewArea' in display,false);
 assert.equal(info.hidDevices.length,4);
 assert.deepEqual(info.hidDevices.map(({uuid,displayUUID,name,hidDescriptor})=>({uuid,displayUUID,name,hidDescriptor})),baseline.hidDevices.map(({uuid,displayUUID,name,hidDescriptor})=>({uuid,displayUUID,name,hidDescriptor})));
 assert.deepEqual(setupEnabledFeatures({hevc:false,testBench:{omitSetupViewAreas:true}}),['iAPChannel']);
 assert.deepEqual(setupEnabledFeatures({hevc:false}),['iAPChannel','viewAreas']);
});

test('MBUX bench changes only /info identity and enables keepAlive stats body',()=>{
 const plan=createTestBenchPlan('mbux-main-screen');
 assert.deepEqual(plan.infoIdentity,{manufacturer:'Mercedes-Benz',model:'MB_E-P-4',sourceVersion:'480.7.4'});
 assert.equal(plan.keepAliveSendStatsAsBody,true);assert.equal(plan.strictMbux,true);assert.equal(plan.strictMainScreenHandoff,true);
 assert.deepEqual(accessoryIdentity(plan),['WinPlay','WinPlay','Roylyl','1.3.0']);
 const info=buildInfoPlist(infoConfig(plan));
 assert.deepEqual([info.manufacturer,info.model,info.sourceVersion,info.keepAliveSendStatsAsBody],['Mercedes-Benz','MB_E-P-4','480.7.4',true]);
 const baseline=buildInfoPlist(infoConfig(createTestBenchPlan('off')));
 assert.equal(info.displays.length,1);assert.equal(info.displays[0].uuid,MAIN_UUID);assert.equal(info.hidDevices.length,4);
 assert.deepEqual(info.hidDevices.map(({uuid,displayUUID,name,hidDescriptor})=>({uuid,displayUUID,name,hidDescriptor})),baseline.hidDevices.map(({uuid,displayUUID,name,hidDescriptor})=>({uuid,displayUUID,name,hidDescriptor})));
 assert.equal(createTestBenchPlan('mbux-main-screen',{strictMbux:false}).strictMbux,false);
 assert.equal(createTestBenchPlan('mbux-main-screen',{strictMbux:false}).strictMainScreenHandoff,false);
});

test('vehicle profile JSON drives display arrays, safe areas, HID descriptors, and audio capabilities',()=>{
 const profiles=loadVehicleProfiles();assert.ok(profiles.length>=14);
 assert.deepEqual(listVehicleProfiles().map(item=>item.id).sort(),profiles.map(item=>item.id).sort());
 for(const profile of profiles){
  const plan=createTestBenchPlan(profile.id),info=buildInfoPlist(infoConfig(plan));
  assert.equal(info.displays.length,profile.displays.length,profile.id);
  assert.equal(info.hidDevices.length,profile.inputDevices.length,profile.id);
  for(const device of info.hidDevices){
   const layout=parseHidReportDescriptor(device.hidDescriptor);
   assert.ok(layout.inputReportBytes>0,`${profile.id} ${device.name}`);
  }
  if(profile.audio.enabled){assert.deepEqual(info.audioFormats,profile.capabilities.audioFormats,profile.id)}
  else {assert.equal('audioFormats' in info,false,profile.id)}
 }
 const portrait=buildInfoPlist(infoConfig(createTestBenchPlan('portrait-dynamic-view-area'))).displays[0];
 assert.equal(portrait.viewAreas.length,3);assert.deepEqual([portrait.widthPixels,portrait.heightPixels],[1200,1920]);
 const bmw=buildInfoPlist(infoConfig(createTestBenchPlan('bmw-idrive-shape-template')));
 assert.equal(bmw.displays.length,2);assert.equal(bmw.displays[1].type,111);
 const safe=buildInfoPlist(infoConfig(createTestBenchPlan('asymmetric-safe-area'))).displays[0];
 assert.deepEqual([safe.viewAreas[0].safeArea.originXPixels,safe.viewAreas[0].safeArea.widthPixels],[52,1700]);
 assert.equal(createTestBenchPlan('toyota-shape-template').vehicleProfile.evidence.status,'synthetic-template');
 assert.equal(createTestBenchPlan('bmw-idrive-shape-template').vehicleProfile.evidence.status,'synthetic-template');
});

test('dynamic HID touch mapping clips to the selected viewArea and parses report limits',()=>{
 const profile=createTestBenchPlan('portrait-dynamic-view-area').vehicleProfile;
 const display=profile.displays[0],device=profile.inputDevices[0];
 const descriptor=require('../build/engine/protocol/hid').profileHidDescriptor(device,display.widthPixels,display.heightPixels);
 const layout=parseHidReportDescriptor(descriptor);
 assert.equal(layout.contactCount,10);assert.equal(layout.xMaximum,1199);assert.equal(layout.yMaximum,1919);
 assert.deepEqual(mapNormalizedTouch(1.5,-1,display,display.viewAreas[2]),{x:1167,y:160});
});

test('CarLetter reset injections only trigger after RECORD and can be selected independently',async()=>{
 const stack=new CpStack({mfi:{},deviceName:'CarPlay',deviceModel:'CarPlay',manufacturer:'CarLetter',deviceId:'02:00:00:00:00:01',btMac:'02:00:00:00:00:02',sourceVersion:'475.8.2',hevc:false,h264:true,main:{widthPixels:1200,heightPixels:1672},port:17000,entertainmentSampleRate:48000,oemLabel:'CarLetter',icons:[],rightHandDrive:false,testBench:{crashOnPostRecordIapLink:true,crashOnTunnelType130:false}});
 const events=[],recordWrites=[];stack.on('test-bench-fault',event=>events.push(event.kind));stack.on('record-written',()=>recordWrites.push(true));
 const session={recordResponseSent:false,iapRelay:{write(){}},pendingEvents:[],closed:false};
 const command={method:'POST',path:'/command',body:encodeBplist({type:'iAPSendMessage',params:{data:Buffer.from([1,2,3])}})};
 stack._handleCommand(command,session);assert.deepEqual(events,[]);
 stack._liveSession=session;stack._openIapMessageRelay=()=>{};stack._recordResponseWritten(session);assert.deepEqual(recordWrites,[true]);
 stack._handleCommand(command,session);assert.deepEqual(events,['iaplink-mib3']);
 await stack._handleSetup({body:encodeBplist({streams:[{type:130}]})},session);assert.deepEqual(events,['iaplink-mib3']);
 clearInterval(session.heartbeat);stack.stop();
});

test('VW3161 first round suppresses ACK after 32-byte challenge',()=>{
 const h=iapHarness(),events=[];
 const signer={certificate:async()=>Buffer.from([1]),sign:async()=>Buffer.alloc(64),protocolMajor:async()=>3};
 const accessory=new Accessory(h.link,signer,{ssid:'TEST',password:'public-test',channel:6,btMac:'02:00:00:00:00:01',apMac:'02:00:00:00:00:02',host:'127.0.0.1',port:17000,pk:'public-test',serial:'TEST'},{testBenchMfiMode:'silence-32'});
 accessory.on('test-bench-event',event=>events.push(event));
 h.feed(0x1d02);h.feed(0xaa02,[param(0,Buffer.alloc(32,5))]);
 assert.equal(h.link.acknowledgmentsSuppressed,true);assert.deepEqual(events,[{code:'mfi-32-silent',length:32}]);
 assert.equal(h.writes.filter(frame=>frame.length>15&&frame[7]===10&&frame.readUInt16BE(13)===0xaa03).length,0);
 accessory.close();
});

test('VW3161 follow-up accepts and signs only a 20-byte challenge',async()=>{
 const h=iapHarness(),events=[];
 const signer={certificate:async()=>Buffer.from([1]),sign:async()=>{throw Error('32-byte signing is not expected')},signLegacy:async digest=>{assert.equal(digest.length,20);return Buffer.alloc(64,8)},protocolMajor:async()=>3};
 const accessory=new Accessory(h.link,signer,{ssid:'TEST',password:'public-test',channel:6,btMac:'02:00:00:00:00:01',apMac:'02:00:00:00:00:02',host:'127.0.0.1',port:17000,pk:'public-test',serial:'TEST'},{testBenchMfiMode:'expect-20'});
 accessory.on('test-bench-event',event=>events.push(event));
 h.feed(0x1d02);h.feed(0xaa02,[param(0,Buffer.alloc(20,6))]);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(h.link.acknowledgmentsSuppressed,false);assert.deepEqual(events,[{code:'mfi-20-accepted',length:20}]);
 assert.equal(h.writes.filter(frame=>frame.length>15&&frame[7]===10&&frame.readUInt16BE(13)===0xaa03).length,1);
 accessory.close();
});
