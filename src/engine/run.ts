import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import { Discovery } from './discovery'
import { CpStack } from './protocol/cpStack'
import { loadOrCreateIdentity, accessoryDeviceId } from './protocol/identity'
import { LocalSigner, validateAuthentication } from './auth'
import { dataDir, writeProtected } from './storage'
import { FrameRateFallback } from './frameRateFallback'
import { Accessory,IapLink } from './iap'
import { NowPlaying } from './nowPlaying'
import { setIapRelayFactory } from './relay'
import { closeMedia,micPacket,reportAudioTransport } from './media'
import { accessPointIdentifier, receiverNetwork } from './networkMode'
import { HandoffRecovery } from './handoffRecovery'
import { VideoFrameGate } from './videoFrameGate'
import {
  BenchReceiverCore,
  closeBenchSocket,
  createReceiverFaultRuntime,
  handleCommonReceiverCommand,
  installBenchSocketFault,
  instrumentIapLink,
  loadReceiverIcons
} from './core'
import type { FaultAdapter } from './bench/faultAdapter'
const send=(msg:any)=>{if(process.connected)process.send?.(msg)}
// Upstream raw diagnostics contain phone identifiers and network addresses.
// The release exposes only our explicit status messages and numeric metrics.
console.log=()=>{};console.warn=()=>{};console.error=()=>{}
let server:net.Server|undefined,bonjour:Discovery|undefined,accessory:Accessory|undefined,bluetooth:ReturnType<typeof spawn>|undefined,active:CpStack|undefined,guard:FrameRateFallback|undefined
const sessions=new Set<CpStack>(),controlSockets=new Set<net.Socket>();let stopRequested=false,hadVideo=false,receivedFrames=0,currentFps=60,settings:any,ticker:NodeJS.Timeout|undefined,videoDeadline:NodeJS.Timeout|undefined,controlConnections=0,networkConfirmed=false
let videoGate:VideoFrameGate|undefined,videoOwner:CpStack|undefined
let videoRecovery:NodeJS.Timeout|undefined,networkDeadline:NodeJS.Timeout|undefined,handoffRecovery:HandoffRecovery|undefined
let mbuxDesktopTimer:NodeJS.Timeout|undefined,mbuxScreenSuspended=false,mbuxRecoveryAwaitingFrame=false
let playing:NowPlaying|undefined
let bluetoothReleased=false
let benchRebootTimer:NodeJS.Timeout|undefined
let benchScenarioEnabled=false,benchGeneration=0,strictConformanceEnabled=false,scenarioScreenReturnTimer:NodeJS.Timeout|undefined,scenarioForceKeyframeAfterReturn=false
let benchFaults:FaultAdapter|undefined
let receiverCore:BenchReceiverCore|undefined
const benchStacks=new Map<number,CpStack>(),benchSessionConfigs=new Map<number,any>(),benchLinks=new Map<string,IapLink>(),benchControlSockets=new Map<number,net.Socket>()
const benchRecordedGenerations=new Set<number>(),benchPendingResets=new Map<number,number|undefined>(),benchResetTimers=new Map<number,NodeJS.Timeout>()
let benchScenarioIdentitySets:any[]=[],benchScenarioProfiles:any[]=[],activeBenchConfig:any,activeBenchHandoff:any
function scheduleBenchReset(generation:number,afterRecordMs=0){const old=benchResetTimers.get(generation);if(old)clearTimeout(old);const timer=setTimeout(()=>{benchResetTimers.delete(generation);if(generation===benchGeneration)shutdown();else benchObservation('fault.applied',{generation,action:'resetReceiver',outcome:'stale-generation-skipped'})},Math.max(0,afterRecordMs));timer.unref?.();benchResetTimers.set(generation,timer)}
function benchObservation(name:string,fields:Record<string,unknown>={}){
 if(!receiverCore)return
 const generation=Number.isInteger(fields.generation)?Number(fields.generation):benchGeneration
 if(name==='rtsp.record.completed'){benchRecordedGenerations.add(generation);if(benchPendingResets.has(generation)){scheduleBenchReset(generation,benchPendingResets.get(generation));benchPendingResets.delete(generation)}}
 receiverCore.observe(name,{...fields,generation})
}
function installBenchFaultRuntime(){
 if(!receiverCore){benchFaults=undefined;return}
 benchFaults=createReceiverFaultRuntime(receiverCore,{
  close:(transport,mode,generation)=>{
   if(transport==='rtsp-control'){closeBenchSocket(benchControlSockets.get(generation),mode);return}
   if(transport==='iap-rfcomm'||transport==='iap-tunnel'){const link=benchLinks.get(`${generation}:${transport}`);if(mode==='blackhole')link?.setBenchBlackhole();else link?.close();return}
   if(transport==='discovery'){if(generation>=Math.max(1,benchGeneration))bonjour?.closeBenchTransport(mode);return}
   benchStacks.get(generation)?.closeBenchTransport(transport,mode)
  },
  replaceIdentity:(target,identityId,generation)=>{
   const identity=benchScenarioIdentitySets.find(value=>value.id===identityId);if(!identity)throw new Error('unknown bench identity id')
   if(generation>=benchGeneration&&target==='control'){const config=benchSessionConfigs.get(generation)||activeBenchConfig;if(config)Object.assign(config,{deviceName:identity.name,deviceModel:identity.model,manufacturer:identity.manufacturer,sourceVersion:identity.sourceVersion,oemLabel:identity.manufacturer});if(activeBenchHandoff)Object.assign(activeBenchHandoff,{receiverName:identity.name,receiverModel:identity.model,receiverManufacturer:identity.manufacturer,receiverSourceVersion:identity.sourceVersion})}
   if(generation>=Math.max(1,benchGeneration)&&target==='discovery')bonjour?.setReceiverIdentity({name:identity.name,model:identity.model,sourceVersion:identity.sourceVersion})
   if(generation>=Math.max(1,benchGeneration)&&target==='probe')bonjour?.setProbeDeviceId(identity.deviceId||identity.id.replace(/[^a-f0-9]/gi,'').padEnd(12,'0').slice(0,12))
  },
  rotateNetwork:(profileId,generation)=>{
   const profile=benchScenarioProfiles.find(value=>value.id===profileId);if(!profile)throw new Error('unknown bench network profile id')
   if(generation>=benchGeneration&&activeBenchHandoff){activeBenchHandoff.ssid=profile.ssid;activeBenchHandoff.channel=profile.channel}
   benchObservation('network.profile.rotated',{generation,profileId,bindingId:profile.bindingId||'',security:profile.security,channel:profile.channel,physicalAssociation:'external-fixture',applied:generation>=Math.max(1,benchGeneration)})
  },
  resetReceiver:(generation,afterRecordMs)=>{if(generation<benchGeneration)return;if(benchRecordedGenerations.has(generation))scheduleBenchReset(generation,afterRecordMs);else benchPendingResets.set(generation,afterRecordMs)}
 })
}
const handshakeStatuses=new Set(['连接iPhone蓝牙RFCOMM服务','iPhone已接受配件识别','MFi认证已通过，等待CarPlay请求','已发送CarPlay参数，等待iPhone网络连接','CarPlay会话已建立，等待视频','已收到视频配置'])
const status=(s:string,detail='')=>send({type:hadVideo&&handshakeStatuses.has(s)?'diagnostic':'status',status:s,detail})
let attemptStarted=0,totalVideoFrames=0,btReceivedBytes=0,btSentBytes=0,negotiations=0,lastStage='初始化'
const errorInfo=(error:any)=>({code:error?.code,errno:error?.errno,syscall:error?.syscall,message:error instanceof Error?error.message:String(error||'')})
const diagnostic=(stage:string,values:object={})=>{lastStage=stage;send({type:'diagnostic',status:'连接诊断：'+stage,detail:JSON.stringify({elapsedMs:Date.now()-attemptStarted,...values})})}
function nativeList(){return new Promise<any>((resolve,reject)=>{const p=spawn(process.env.WINPLAY_NATIVE!,['list'],{windowsHide:true});let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.on('error',()=>reject(new Error('蓝牙桥接程序无法运行')));p.on('close',code=>{try{if(code!==0)throw new Error(err);resolve(JSON.parse(out))}catch(e){reject(e)}})})}
function network(cfg:any){const nics=os.networkInterfaces(),selected=nics[cfg.networkInterface];if(!selected)throw new Error('请选择接收端网络接口：移动热点虚拟接口或现有局域网Wi-Fi接口')
 return receiverNetwork(selected)
}
async function begin(cfg:any){
 attemptStarted=Date.now();settings=cfg;currentFps=cfg.fps;stopRequested=false;bluetoothReleased=false;controlConnections=0;networkConfirmed=false;mbuxScreenSuspended=false;mbuxRecoveryAwaitingFrame=false
 if(mbuxDesktopTimer)clearTimeout(mbuxDesktopTimer);mbuxDesktopTimer=undefined
 let controlSequence=0
 const listeningPort=Number.isInteger(cfg.port)&&cfg.port>=1&&cfg.port<=65535?cfg.port:17000
 const signer=new LocalSigner(path.join(dataDir,'authentication'));const identity=loadOrCreateIdentity();const nic=network(cfg)
 diagnostic('网络参数选定',{family:nic.family,alternateFamily:nic.alternateFamily||'none',ipv6ScopeValid:!!nic.scope,channel:cfg.channel,accessPointProvided:!!cfg.accessPointMac})
 const bt=await nativeList()
 diagnostic('蓝牙枚举完成',{pairedDevices:bt.devices.length,selectedPresent:bt.devices.some((d:any)=>d.address===cfg.targetBluetooth)})
 const deviceId=accessoryDeviceId(identity.pubRaw)
 receiverCore=new BenchReceiverCore({
  profileId:cfg.testBenchProfile,
  width:cfg.width,
  height:cfg.height,
  fps:cfg.fps,
  port:listeningPort,
  deviceId,
  btMac:bt.adapter,
  networkScope:nic.scope,
  mfi:signer,
  icons:loadReceiverIcons(process.env.WINPLAY_RESOURCES!),
  audioDevice:()=>settings.outputDevice||undefined,
  audioInputDevice:()=>settings.inputDevice||undefined,
  testBenchOptions:{
   mfi32SilentSeen:cfg.testBenchMfi32SilentSeen===true,
   crashOnPostRecordIapLink:cfg.testBenchCrashIapLink,
   crashOnTunnelType130:cfg.testBenchCrashTunnel130,
   strictMbux:cfg.testBenchStrictMbux!==false
  },
  strictConformance:strictConformanceEnabled,
  benchScenario:benchScenarioEnabled,
  transport:cfg.wirelessMode==='lan'?'wireless-lan':'wireless-hotspot',
  send
 })
 const bench=receiverCore.plan
 const config:any=receiverCore.config
 config.audioVolume=(type:number)=>type===2?settings.callVolume:type===1?1:settings.mediaVolume
 config.audioDevice=()=>settings.outputDevice||undefined
 config.audioInputDevice=()=>settings.inputDevice||undefined
 diagnostic('接收进程启动',{mode:cfg.wirelessMode,requestedFps:cfg.fps,width:cfg.width,height:cfg.height,testBench:bench.id,reference:bench.reference||undefined,sourceCanvas:bench.sourceCanvas,airplayVideo:bench.airplayVideo,receiverCanvas:bench.receiverCanvas,mainViewAreas:!bench.omitMainViewArea,setupViewAreas:!bench.omitSetupViewAreas})
 videoGate=new VideoFrameGate({send:frame=>send({type:'video-frame',...frame}),pause:paused=>(active||videoOwner)?.setMainVideoBackpressure(paused),requestKey:()=>(active||videoOwner)?.forceMainKeyframe()})
 if(stopRequested)return
 if(!bt.devices.some((d:any)=>d.address===cfg.targetBluetooth))throw new Error('请选择已在Windows中配对的iPhone')
 const networkWaitDetail=cfg.wirelessMode==='lan'?'蓝牙认证已通过，但尚未收到iPhone的网络连接。请确认两端使用可互访的同一网络，允许WinPlay安装目录中resources\
ode\
ode.exe通过Windows防火墙，并检查路由器的访客网络或客户端隔离。可在iPhone上重新加入Wi-Fi，或改用本机移动热点。':'请确认iPhone已加入Windows移动热点，并检查当前网络接口和防火墙。'
 const armVideoDeadline=()=>{if(videoDeadline)clearTimeout(videoDeadline);videoDeadline=setTimeout(()=>{if(!hadVideo&&!stopRequested){status(networkConfirmed?'CarPlay视频连接超时':'iPhone网络连接超时',networkConfirmed?'请检查当前无线模式的网络接口和防火墙':networkWaitDetail);shutdown()}},45000)}
 activeBenchConfig=config
 installBenchFaultRuntime()
 benchObservation('run.started',{generation:0})
 let activeLink:IapLink,bootstrapAccessory:Accessory|undefined;const accessories=new Set<Accessory>(),openLinks=new Set<IapLink>()
 const applyGuard=(fps:number)=>{config.main.fps=fps;currentFps=fps;guard=new FrameRateFallback(fps,next=>{
  if(stopRequested||hadVideo)return
  if(!bootstrapAccessory?.authenticated||!openLinks.has(bootstrapAccessory.link)){status('帧率回退失败，请重新启动接收','蓝牙交接通道已关闭，请选择60fps后重新启动接收。');shutdown();return}
  active=undefined;videoOwner=undefined;accessory=bootstrapAccessory;activeLink=bootstrapAccessory.link;networkConfirmed=false
  for(const stack of [...sessions])stack.stop();sessions.clear();applyGuard(next);guard?.negotiationStarted();if(next<=60)armVideoDeadline();send({type:'requested-fps',requested:settings.fps,attempt:next})
  bootstrapAccessory.startCarPlay(true).then(sent=>{if(!sent&&!stopRequested){status('帧率回退失败，请重新启动接收');shutdown()}}).catch(error=>{if(!stopRequested){diagnostic('帧率回退参数发送失败',errorInfo(error));status('帧率回退失败，请重新启动接收');shutdown()}})
 })};applyGuard(cfg.fps)
server=net.createServer(socket=>{if(stopRequested||sessions.size>=8){socket.destroy();return}controlSockets.add(socket);controlConnections=controlSockets.size;if(!networkConfirmed)status('网络控制连接已到达','连接数：'+controlConnections);const generation=++benchGeneration;const {stack,config:stackConfig}=receiverCore!.createStack(generation);sessions.add(stack);stack.setAudioActive(true)
  const connectionId=++controlSequence;diagnostic('网络控制连接到达',{connection:connectionId,peerFamily:socket.remoteFamily,localPort:socket.localPort,peerPort:socket.remotePort});socket.on('error',error=>diagnostic('网络控制套接字错误',{connection:connectionId,...errorInfo(error)}));socket.on('close',hadError=>diagnostic('网络控制套接字关闭',{connection:connectionId,hadError,videoReceived:hadVideo}));
  let benchRecordAt=0
  installBenchSocketFault(socket,benchFaults,generation)
  if(benchScenarioEnabled){benchStacks.set(generation,stack);benchSessionConfigs.set(generation,stackConfig);benchControlSockets.set(generation,socket);socket.on('close',()=>{benchStacks.delete(generation);benchSessionConfigs.delete(generation);benchControlSockets.delete(generation);benchObservation('transport.closed',{generation,transport:'rtsp-control',direction:'in'});benchObservation('session.closed',{generation,transport:'rtsp-control',direction:'in'})})}
  benchObservation('session.generation.started',{generation,transport:'rtsp-control',direction:'in'})
  stack.on('bench-observation',(event:Record<string,unknown>)=>benchObservation(String(event.name||'rtsp.setup.completed'),{...event,generation}))
  stack.on('session-active',()=>{
   if(stopRequested||!sessions.has(stack)||!stack.hasVerifiedSession)return
   if(active&&active!==stack){diagnostic('拒绝额外会话',{connection:connectionId});stack.stop();return}
   const first=active!==stack;active=stack
   // TCP probes do not establish a session. Suppress bootstrap only after
   // pair-verify, target-device selection and the authenticated RECORD request.
   networkConfirmed=true;handoffRecovery?.networkConnected();if(networkDeadline){clearTimeout(networkDeadline);networkDeadline=undefined}if(first&&currentFps<=60)armVideoDeadline()
   diagnostic('CarPlay会话建立',{connection:connectionId});status('CarPlay会话已建立，等待视频');guard?.negotiationStarted()
  })
  stack.on('record-written',()=>{if(bench.rebootAfterRecordMs!==undefined&&!benchRecordAt)benchRecordAt=Date.now()})
  stack.on('test-bench-event',(event:Record<string,unknown>)=>receiverCore!.emitProfileEvent(event))
  stack.on('host-screen-suspended',()=>{
   if(!bench.mainScreenHandoff||stopRequested||active!==stack)return
   mbuxScreenSuspended=true;mbuxRecoveryAwaitingFrame=false
   if(videoRecovery){clearTimeout(videoRecovery);videoRecovery=undefined}
   if(mbuxDesktopTimer)clearTimeout(mbuxDesktopTimer)
   status('当前在模拟车机桌面，控制/音频继续保持')
   mbuxDesktopTimer=setTimeout(()=>{
    mbuxDesktopTimer=undefined
    if(mbuxScreenSuspended&&!stopRequested&&active===stack){receiverCore!.emitProfileEvent({code:'main-screen-desktop-resident',durationMs:bench.desktopResidenceMs});status('车机桌面已驻留超过10秒，会话仍保持')}
   },bench.desktopResidenceMs??10000)
  })
  stack.on('test-bench-fault',(fault:{kind:string})=>{
   if(bench.rebootAfterRecordMs===undefined)return
   const recordElapsedMs=benchRecordAt?Date.now()-benchRecordAt:0
   const delayMs=Math.max(0,bench.rebootAfterRecordMs-recordElapsedMs)
   send({type:'bench-event',profile:bench.id,event:{code:'receiver-reboot-scheduled',kind:fault.kind,recordElapsedMs,delayMs}})
   diagnostic('兼容性台架：按RECORD后延时注入接收端复位',{kind:fault.kind,recordElapsedMs,delayMs,profile:bench.id})
   if(!benchRebootTimer)benchRebootTimer=setTimeout(()=>{benchRebootTimer=undefined;diagnostic('兼容性台架：模拟接收端复位',{kind:fault.kind});shutdown()},delayMs)
  })
  stack.on('video-config',(data:Buffer)=>{if(stopRequested||active&&active!==stack)return;videoOwner=stack;const generation=videoGate?.configure(data);diagnostic('视频配置到达',{connection:connectionId,generation,configBytes:data.length,requestedWidth:cfg.width,requestedHeight:cfg.height});if(bench.mainScreenHandoff&&mbuxRecoveryAwaitingFrame)receiverCore!.emitProfileEvent({code:'main-screen-video-config'});status('已收到视频配置');send({type:'video-config',data,generation,width:cfg.width,height:cfg.height})})
  stack.on('video-frame',(data:Buffer)=>{if(stopRequested||active&&active!==stack)return;videoOwner=stack;receivedFrames++;totalVideoFrames++;if(videoRecovery){clearTimeout(videoRecovery);videoRecovery=undefined;diagnostic('视频通道恢复',{connection:connectionId});status('正在接收CarPlay视频')}if(mbuxRecoveryAwaitingFrame){mbuxRecoveryAwaitingFrame=false;receiverCore!.emitProfileEvent({code:'main-screen-video-first-frame'})}if(!hadVideo){hadVideo=true;diagnostic('视频首帧到达',{connection:connectionId,frameBytes:data.length});guard?.videoStarted();if(videoDeadline)clearTimeout(videoDeadline);status('正在接收CarPlay视频');send({type:'connected'})}if(scenarioForceKeyframeAfterReturn&&active===stack){scenarioForceKeyframeAfterReturn=false;stack.forceMainKeyframe()}videoGate?.push(data,Number(process.hrtime.bigint()/1000n))})
  stack.on('video-ended',()=>{if(hadVideo&&!stopRequested&&active===stack){videoGate?.recover('reconnect');if(videoRecovery)clearTimeout(videoRecovery);if(bench.mainScreenHandoff&&bench.suspendVideoRecovery&&mbuxScreenSuspended){videoRecovery=undefined;status('当前在模拟车机桌面，控制/音频继续保持');return}benchObservation('video.recovery.started',{generation,transport:'video-tcp',direction:'in'});status('视频通道正在重新连接');videoRecovery=setTimeout(()=>{status('视频通道恢复超时');shutdown()},8000)}})
  stack.on('session-ended',()=>{
   diagnostic('CarPlay会话结束',{connection:connectionId,wasActive:active===stack,videoReceived:hadVideo});
   sessions.delete(stack);const wasActive=active===stack;if(wasActive)active=undefined;stack.stop()
   if(stopRequested||!wasActive)return
   if(hadVideo){if(wasActive)shutdown();return}
   if(wasActive&&currentFps<=60){status('iPhone结束连接，未收到视频，请重新启动接收');shutdown()}
   else guard?.failed()
  })
  stack.on('connection-closed',()=>{sessions.delete(stack);controlSockets.delete(socket);controlConnections=controlSockets.size;if(active===stack)active=undefined;if(videoOwner===stack)videoOwner=undefined;if(!controlConnections&&!networkConfirmed&&!stopRequested)bonjour?.announce()})
  stack.on('host-ui-requested',()=>{if(active===stack)send({type:'show-settings'})});stack.on('error',(error:any)=>{diagnostic('CarPlay协议错误',{connection:connectionId,...errorInfo(error)});if(!active||active===stack)status('CarPlay协议错误，请重新启动接收')})
  stack.on('protocol-state',(stage:string,detail:string)=>{if(!active||active===stack)status(stage,detail)});stack.deviceFilter=id=>(!active||active===stack)&&id.replace(/[^a-f0-9]/gi,'').toLowerCase()===cfg.targetBluetooth.replace(/[^a-f0-9]/gi,'').toLowerCase();
  stack.attachSocket(socket)
 });server.on('error',error=>{if(!stopRequested){diagnostic('接收端监听失败',errorInfo(error));status('TCP'+listeningPort+'接收端口不可用，请检查端口占用');shutdown()}});await new Promise<void>((resolve,reject)=>{server!.once('error',reject);server!.listen({port:listeningPort,host:'::',ipv6Only:false},resolve)});if(stopRequested)return;status('网络接收端已就绪','TCP'+listeningPort+'；IPv4/IPv6双栈监听；接入点标识：'+(cfg.wirelessMode==='lan'&&cfg.accessPointMac?'已提供':'使用接口标识'))
 bonjour=new Discovery(cfg.networkInterface,{deviceId,pk:identity.pkHex,pi:identity.pairingId,btMac:bt.adapter},cfg.targetBluetooth,()=>!!accessory?.authenticated&&!networkConfirmed&&!stopRequested,s=>send({type:'diagnostic',status:s}),benchScenarioEnabled?{benchEvent:(name,attributes)=>benchObservation(name,{generation:Math.max(1,benchGeneration),transport:'discovery',direction:'in',attributes}),benchFault:(direction,payload,forward)=>{const generation=Math.max(1,benchGeneration),adapter=benchFaults;if(adapter)void adapter.intercept({transport:'discovery',direction,generation},payload,()=>forward(payload)).catch(()=>{});else forward(payload)}}:undefined)
 let stream:Duplex
 status('连接iPhone蓝牙RFCOMM服务');bluetooth=spawn(process.env.WINPLAY_NATIVE!,['bluetooth',cfg.targetBluetooth],{windowsHide:true});let bluetoothError='';bluetooth.stderr!.on('data',b=>bluetoothError=(bluetoothError+b).slice(-512));bluetooth.on('error',()=>{status('蓝牙桥接启动失败');shutdown()});bluetooth.on('exit',code=>{if(stopRequested||bluetoothReleased||networkConfirmed)return;if(!hadVideo&&code!==0){status('蓝牙RFCOMM连接失败',bluetoothError);shutdown()}})
  let firstBluetoothData=true;stream=new Duplex({read(){},write(chunk,_encoding,cb){btSentBytes+=chunk.length;bluetooth!.stdin!.write(chunk,cb)}});bluetooth.stdout!.on('data',b=>{btReceivedBytes+=b.length;if(firstBluetoothData){firstBluetoothData=false;diagnostic('蓝牙首批数据到达',{bytes:b.length})}stream.push(b)});bluetooth.stdout!.on('end',()=>{diagnostic('蓝牙接收通道关闭',{btReceivedBytes,btSentBytes,released:bluetoothReleased});stream.push(null)});stream.on('close',()=>bluetooth?.kill());bluetooth.on('exit',(code,signal)=>diagnostic('蓝牙桥接退出',{exitCode:code,signal,released:bluetoothReleased,videoReceived:hadVideo,btReceivedBytes,btSentBytes}));
 const handoff={ssid:cfg.ssid,password:cfg.password,channel:cfg.channel,btMac:bt.adapter,apMac:accessPointIdentifier(cfg,nic.mac),host:nic.host,port:listeningPort,pk:identity.pkHex,serial:'WINPLAY-'+identity.pairingId.toUpperCase(),receiverName:bench.identity.name,receiverModel:bench.identity.model,receiverManufacturer:bench.identity.manufacturer,receiverSourceVersion:bench.identity.sourceVersion,accessoryVersion:bench.identity.accessoryVersion}
 activeBenchHandoff=handoff
 status('网络发现：连接参数已准备/'+nic.family)
 handoffRecovery=new HandoffRecovery({alternateHost:nic.alternateHost,onFallback:host=>{
  if(stopRequested||networkConfirmed||!bootstrapAccessory?.authenticated)return;
  if(!openLinks.has(bootstrapAccessory.link)){status('网络发现：蓝牙通道已关闭，保留原网络等待期限');return}
  handoff.host=host;bonjour?.announce();status('正在切换CarPlay连接地址',nic.alternateFamily==='IPv6'?'改用IPv6重试；Windows网络设置保持不变。':'改用IPv4重试；Windows网络设置保持不变。');
  bootstrapAccessory.startCarPlay(true).catch(()=>{if(!stopRequested&&!networkConfirmed)status('网络发现：备用连接参数未能发送，保留原网络等待期限')})
 },onWait:cfg.wirelessMode==='lan'?()=>{if(!stopRequested&&!networkConfirmed)status('仍在等待iPhone网络连接',networkWaitDetail)}:undefined})
 if(networkConfirmed)handoffRecovery.networkConnected()
 const bindAccessory=(link:IapLink,tunnel=false)=>{const previous=accessory;activeLink=link;openLinks.add(link);const linkGeneration=Math.max(1,benchGeneration),linkTransport=tunnel?'iap-tunnel':'iap-rfcomm',benchLinkKey=`${linkGeneration}:${linkTransport}`;const current=new Accessory(link,signer,handoff,{bootstrap:!tunnel,canStart:()=>!stopRequested&&!networkConfirmed,testBenchMfiMode:bench.mfiMode,benchScenario:benchScenarioEnabled||strictConformanceEnabled});accessory=current;accessories.add(current);if(!tunnel)bootstrapAccessory=current
  current.on('test-bench-event',(event:object)=>receiverCore!.emitProfileEvent(event as Record<string,unknown>))
  current.on('bench-observation',(event:Record<string,unknown>)=>benchObservation(String(event.name||'iap.message.received'),{...event,generation:linkGeneration,transport:linkTransport}))
  if(benchScenarioEnabled)benchLinks.set(benchLinkKey,current.link)
  instrumentIapLink(current.link,{adapter:benchFaults,generation:linkGeneration,transport:linkTransport,observe:benchObservation})
  current.on('closed',()=>{openLinks.delete(link);accessories.delete(current);if(benchLinks.get(benchLinkKey)===link)benchLinks.delete(benchLinkKey)})
  current.on('availability',available=>{if(!tunnel&&!available&&negotiations)handoffRecovery?.cancel()})
  current.on('status',s=>{if(!stopRequested&&accessory===current){status(s);if(tunnel&&current.authenticated){bluetoothReleased=true;previous?.close();bluetooth?.kill()}}});current.on('negotiation',()=>{if(!stopRequested&&accessory===current){
   negotiations++;diagnostic('iAP参数协商完成',{transport:tunnel?'network':'bluetooth',negotiations,networkConnected:networkConfirmed,videoReceived:hadVideo});if(tunnel||networkConfirmed)return;
   guard?.negotiationStarted();handoffRecovery?.negotiationStarted();bonjour?.announce();
   // Address retries and repeated iPhone requests must not extend a failed
   // network attempt indefinitely or disturb an already established session.
   if(!networkConfirmed&&!networkDeadline)networkDeadline=setTimeout(()=>{if(!networkConfirmed&&!stopRequested){diagnostic('网络交接超时',bonjour?.summary()||{});status('iPhone网络连接超时',networkWaitDetail);shutdown()}},45000);
   if(currentFps<=60&&!videoDeadline)armVideoDeadline();
   status('已发送CarPlay参数，等待iPhone网络连接')
  }});current.on('failed',s=>{if(!tunnel&&networkConfirmed){diagnostic('蓝牙交接通道结束',{networkConnected:true});current.close();return}if(accessory===current){status(s);shutdown()}})
  link.on('transport-closed',()=>{openLinks.delete(link);benchObservation('transport.closed',{generation:linkGeneration,transport:linkTransport,direction:'in'});if(accessory===current&&(tunnel||!current.authenticated))shutdown()});current.on('now-playing',p=>playing?.apply(p));link.on('file',b=>playing?.file(b));return current
 }
 playing=new NowPlaying((state,artChanged)=>send({type:'now-playing',state,artChanged}),b=>activeLink.send(b,12));bindAccessory(new IapLink(stream))
 setIapRelayFactory(()=>{
  let protocol:Duplex;const relay=new Duplex({read(){},write(b,_enc,cb){protocol.push(Buffer.from(b));cb()}});protocol=new Duplex({read(){},write(b,_enc,cb){relay.push(Buffer.from(b));cb()}});relay.on('close',()=>protocol.destroy());bindAccessory(new IapLink(protocol,{initiate:true,zeroAck:true}),true);return relay
 })
 process.once('exit',()=>{for(const a of accessories)a.close()})
 let videoDiagnosticTick=0
 ticker=setInterval(()=>{videoGate?.tick();send({type:'metrics',requested:settings.fps,attempt:currentFps,receivedFps:receivedFrames});receivedFrames=0;if(++videoDiagnosticTick%10===0)reportAudioTransport();if(videoDiagnosticTick%10===0&&videoGate)send({type:'video-diagnostic',...videoGate.diagnostics()});if(playing)send({type:'position',positionMs:playing.position()})},1000)
 send({type:'started',requested:cfg.fps});status(cfg.wirelessMode==='lan'?'局域网接收已启动，请确认两端在同一Wi-Fi':'本机热点接收已启动，请让iPhone接入Windows移动热点')
}
function shutdown(){if(stopRequested)return;if(scenarioScreenReturnTimer)clearTimeout(scenarioScreenReturnTimer);scenarioScreenReturnTimer=undefined;benchObservation('run.stopped',{generation:benchGeneration});diagnostic('接收结束汇总',{lastStage,controlConnections,negotiations,totalVideoFrames,btReceivedBytes,btSentBytes,videoReceived:hadVideo,authenticated:!!accessory?.authenticated});stopRequested=true;if(benchRebootTimer)clearTimeout(benchRebootTimer);benchRebootTimer=undefined;for(const timer of benchResetTimers.values())clearTimeout(timer);benchResetTimers.clear();benchPendingResets.clear();if(mbuxDesktopTimer)clearTimeout(mbuxDesktopTimer);mbuxDesktopTimer=undefined;videoGate?.close();videoGate=undefined;videoOwner=undefined;playing?.close();guard?.cancel();handoffRecovery?.cancel();if(networkDeadline)clearTimeout(networkDeadline);if(videoRecovery)clearTimeout(videoRecovery);if(ticker)clearInterval(ticker);if(videoDeadline)clearTimeout(videoDeadline);for(const stack of [...sessions])stack.stop();sessions.clear();accessory?.close();setIapRelayFactory(undefined);bluetooth?.kill();closeMedia();bonjour?.destroy();server?.close();hadVideo=false;send({type:'stopped'});setTimeout(()=>process.exit(0),250).unref()}
function mainScreenHandoff(action:'take'|'request',strict:boolean){
 if(!receiverCore?.mainScreenHandoff)return
 if(action==='take'){active?.takeMainScreen();return}
 const requested=active?.requestCarPlayUi(strict)===true
 if(!requested)return
 mbuxScreenSuspended=false;mbuxRecoveryAwaitingFrame=true
 if(mbuxDesktopTimer){clearTimeout(mbuxDesktopTimer);mbuxDesktopTimer=undefined}
 if(videoRecovery)clearTimeout(videoRecovery)
 status('已发送 requestUI，等待手机恢复主屏视频')
 videoRecovery=setTimeout(()=>{videoRecovery=undefined;if(mbuxRecoveryAwaitingFrame&&!stopRequested){status('requestUI 后未收到视频首帧');shutdown()}},receiverCore.requestUiRecoveryMs)
}
process.on('message',async(msg:any)=>{try{
 if(msg.command==='start'){benchScenarioEnabled=typeof msg.settings?.benchScenarioId==='string'&&msg.settings.benchScenarioId.length>0;strictConformanceEnabled=msg.settings?.strictConformance===true;benchGeneration=0;benchStacks.clear();benchSessionConfigs.clear();benchLinks.clear();benchControlSockets.clear();benchRecordedGenerations.clear();benchPendingResets.clear();for(const timer of benchResetTimers.values())clearTimeout(timer);benchResetTimers.clear();benchScenarioIdentitySets=Array.isArray(msg.settings?.benchScenarioIdentities)?msg.settings.benchScenarioIdentities:[];benchScenarioProfiles=Array.isArray(msg.settings?.benchScenarioProfiles)?msg.settings.benchScenarioProfiles:[];activeBenchConfig=undefined;activeBenchHandoff=undefined;receiverCore=undefined;benchFaults=undefined;process.env.WINPLAY_BENCH_SCENARIO=benchScenarioEnabled?'1':'';await begin(msg.settings);return}
 if(msg.command==='stop'){shutdown();return}
 const handled=await handleCommonReceiverCommand(msg,{
  getActive:()=>active,
  getVideoOwner:()=>videoOwner,
  getSessions:()=>sessions,
  getVideoGate:()=>videoGate,
  getFaults:()=>benchFaults,
  getSettings:()=>settings,
  getGeneration:()=>benchGeneration,
  observe:benchObservation,
  supportsMainScreenHandoff:()=>receiverCore?.mainScreenHandoff===true,
  mainScreenHandoff,
  networkConditions:value=>{const ipv6LinkLocalOnly=value.ipv6LinkLocalOnly===true,mdnsDelayMs=Number(value.mdnsDelayMs)||0;bonjour?.setBenchConditions({ipv6LinkLocalOnly,mdnsDelayMs});benchObservation('network.profile.rotated',{generation:benchGeneration,profileId:'control-network-conditions',family:ipv6LinkLocalOnly?'ipv6':'interface',mdnsDelayMs,ipv6LinkLocalOnly})},
  screenReturned:accepted=>{scenarioScreenReturnTimer=undefined;scenarioForceKeyframeAfterReturn=accepted},
  trackScreenReturnTimer:timer=>{scenarioScreenReturnTimer=timer},
  seek:positionMs=>{if(playing?.seek(positionMs))accessory?.seek(Math.round(playing.state.positionMs))},
  microphone:(id,data,samples)=>micPacket(id,data,samples)
 })
 if(handled)return
 if(msg.command==='validate-auth'){validateAuthentication(Buffer.from(msg.key),Buffer.from(msg.cert));send({type:'auth-valid'})}
 if(msg.command==='import-auth'){validateAuthentication(Buffer.from(msg.key),Buffer.from(msg.cert));const dir=path.join(dataDir,'authentication');fs.mkdirSync(dir,{recursive:true});writeProtected(path.join(dir,'identity.pk8.dpapi'),Buffer.from(msg.key));writeProtected(path.join(dir,'certificate.p7b.dpapi'),Buffer.from(msg.cert));send({type:'auth-imported'});setTimeout(()=>process.exit(0),100)}
 }catch(e){diagnostic('命令执行失败',{command:msg.command,...errorInfo(e)});status((e as Error).message);shutdown()}})
process.on('disconnect',shutdown);process.on('uncaughtException',(error)=>{diagnostic('接收进程异常',errorInfo(error));status('接收进程异常，请重新启动接收');shutdown()})
