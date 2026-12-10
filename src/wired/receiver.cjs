'use strict';

const path = require('node:path');
const {EventEmitter} = require('node:events');
const {Duplex} = require('node:stream');
const {checkUsb, installScope} = require('./usb-sockets.cjs');
const {openAppleService} = require('./apple-service.cjs');
const {wiredIdentity, wiredStartSession} = require('./session-messages.cjs');
const engine = path.resolve(__dirname, '../../build/engine');
const {loadOrCreateIdentity, accessoryDeviceId} = require(path.join(engine, 'protocol/identity'));
const {LocalSigner} = require(path.join(engine, 'auth'));
const {Accessory,IapLink,fields,csm,param,u16}=require(path.join(engine,'iap'));
const {VideoFrameGate}=require(path.join(engine,'videoFrameGate'));
const {FrameRateFallback}=require(path.join(engine,'frameRateFallback'));
const {NowPlaying}=require(path.join(engine,'nowPlaying'));
const {setIapRelayFactory}=require(path.join(engine,'relay'));
const {closeMedia,micPacket}=require(path.join(engine,'media'));
const {
  BenchReceiverCore,
  closeBenchSocket,
  createReceiverFaultRuntime,
  handleCommonReceiverCommand,
  installBenchSocketFault,
  instrumentIapLink,
  loadReceiverIcons
} = require(path.join(engine, 'core'));

const send = process.send?.bind(process);
const status = (text, detail='') => send?.({type:'status',status:text,detail});
const lifetime = new AbortController();
const links = new Set(), sessions = new Set();
let settings, active, bridge, listener, discovery, gate, playing, accessory, activeLink;
let deadline, metrics, fallback, videoRecovery, stopping=false, receivedFrames=0, receivedVideo=false;
let core, faults, generation=0, recordWrittenAt=0, pendingResetMs, resetTimer;
let desktopTimer, screenReturnTimer, screenSuspended=false, recoveryAwaitingFrame=false;
const controlSockets=new Map();
const iapLinks=new Map();

function stop() {
  if(stopping)return;
  core?.observe('run.stopped',{generation:core.generationNumber});
  stopping=true;
  clearTimeout(deadline);
  clearTimeout(videoRecovery);
  clearTimeout(resetTimer);
  clearTimeout(desktopTimer);
  clearTimeout(screenReturnTimer);
  for(const socket of controlSockets.values())socket.destroy();
  controlSockets.clear();
  fallback?.cancel();
  clearInterval(metrics);
  lifetime.abort();
  discovery?.stop();
  gate?.close();
  listener?.close();
  playing?.close();
  setIapRelayFactory(undefined);
  for(const stack of sessions)stack.stop();
  for(const link of links)link.close();
  bridge?.child.kill();
  closeMedia();
  if(process.connected)send({type:'stopped'});
  setTimeout(()=>process.exit(0),100).unref();
}

async function begin(configured) {
  if(settings || stopping)return;
  settings=configured;
  const usb=settings.wiredUsb;
  const started=Date.now();
  const scope=await checkUsb(usb,lifetime.signal);
  lifetime.signal.throwIfAborted();
  send?.({type:'diagnostic',status:'连接诊断：已复核USB接收网卡',detail:JSON.stringify({elapsedMs:Date.now()-started})});
  console.log=console.warn=console.error=()=>{};
  const serviceStarted=Date.now();
  bridge=await openAppleService(usb.deviceId,lifetime.signal);
  if(stopping){bridge.child.kill();return;}
  send?.({type:'diagnostic',status:'连接诊断：Apple有线控制服务已就绪',detail:JSON.stringify({elapsedMs:Date.now()-serviceStarted})});
  const {acceptVerifiedPeer,acceptAuthenticatedPeer,createControlServer}=installScope(scope);
  const identity=loadOrCreateIdentity();
  const signer=new LocalSigner(path.join(process.env.WINPLAY_DATA,'authentication'));
  const port=Number.isInteger(settings.port)&&settings.port>=1&&settings.port<=65535?settings.port:17000;
  core=new BenchReceiverCore({
    profileId:settings.testBenchProfile,
    width:settings.width,
    height:settings.height,
    fps:settings.fps,
    port,
    deviceId:accessoryDeviceId(identity.pubRaw),
    btMac:usb.mac,
    networkScope:scope.index,
    mfi:signer,
    icons:loadReceiverIcons(process.env.WINPLAY_RESOURCES),
    audioDevice:()=>settings.outputDevice||undefined,
    audioInputDevice:()=>settings.inputDevice||undefined,
    testBenchOptions:{
      mfi32SilentSeen:settings.testBenchMfi32SilentSeen===true,
      crashOnPostRecordIapLink:settings.testBenchCrashIapLink,
      crashOnTunnelType130:settings.testBenchCrashTunnel130,
      strictMbux:settings.testBenchStrictMbux!==false
    },
    strictConformance:settings.strictConformance===true,
    benchScenario:typeof settings.benchScenarioId==='string'&&settings.benchScenarioId.length>0,
    transport:'wired-usb',
    send
  });
  const plan=core.plan;
  const config=core.config;
  config.audioVolume=type=>type===2?settings.callVolume:type===1?1:settings.mediaVolume;
  const identityConfig={
    serial:'WINPLAY-'+identity.pairingId,
    btMac:'',
    ssid:'',
    password:'',
    receiverName:config.deviceName,
    receiverModel:config.deviceModel,
    receiverManufacturer:config.manufacturer,
    receiverSourceVersion:config.sourceVersion,
    accessoryVersion:plan.identity.accessoryVersion
  };
  faults=createReceiverFaultRuntime(core,{
    close:(transport,mode,generation)=>{
      if(transport==='rtsp-control'){closeBenchSocket(controlSockets.get(generation),mode);return}
      if(transport==='iap-rfcomm'||transport==='iap-tunnel'){
        const link=iapLinks.get(`${generation}:${transport}`);
        if(mode==='blackhole')link?.setBenchBlackhole();else link?.close();
        return;
      }
      if(transport==='discovery'){if(mode==='blackhole')return;discovery?.stop();return}
      for(const stack of sessions)stack.closeBenchTransport(transport,mode);
    },
    replaceIdentity:(target,identityId,generation)=>{
      const replacement=(settings.benchScenarioIdentities||[]).find(item=>item.id===identityId);
      if(!replacement)throw new Error('unknown bench identity id');
      if(generation>=core.generationNumber&&target==='control'){
        Object.assign(config,{deviceName:replacement.name,deviceModel:replacement.model,manufacturer:replacement.manufacturer,sourceVersion:replacement.sourceVersion,oemLabel:replacement.manufacturer});
        Object.assign(identityConfig,{receiverName:replacement.name,receiverModel:replacement.model,receiverManufacturer:replacement.manufacturer,receiverSourceVersion:replacement.sourceVersion,accessoryVersion:replacement.accessoryVersion||identityConfig.accessoryVersion});
      }
    },
    rotateNetwork:(profileId,generation)=>{
      const profile=(settings.benchScenarioProfiles||[]).find(item=>item.id===profileId);
      if(!profile)throw new Error('unknown bench network profile id');
      core.observe('network.profile.rotated',{generation,profileId,bindingId:profile.bindingId||'',security:profile.security,channel:profile.channel,physicalAssociation:'usb-ncm',applied:true});
    },
    resetReceiver:(generation,afterRecordMs)=>{
      if(generation<core.generationNumber)return;
      const schedule=delay=>{
        clearTimeout(resetTimer);
        resetTimer=setTimeout(()=>stop(),Math.max(0,delay));
        resetTimer.unref?.();
      };
      if(recordWrittenAt)schedule(Math.max(0,(afterRecordMs||0)-(Date.now()-recordWrittenAt)));
      else pendingResetMs=afterRecordMs||0;
    }
  });
  core.observe('run.started',{generation:0});
  gate=new VideoFrameGate({send:frame=>send({type:'video-frame',...frame}),
    pause:on=>active?.setMainVideoBackpressure(on),requestKey:()=>active?.forceMainKeyframe()});
  playing=new NowPlaying((state,artChanged)=>send({type:'now-playing',state,artChanged}),bytes=>activeLink?.send(bytes,12));
  let listening=false, available=false, handoffSent=false, primaryLink;
  const startSession=()=>{
    if(!listening||!available||!accessory?.authenticated||handoffSent||stopping)return;
    const message=wiredStartSession({address:scope.local,port:config.port,mac:usb.mac,publicKey:identity.pkHex,sourceVersion:config.sourceVersion});
    primaryLink.send(message);
    handoffSent=true;
    fallback?.negotiationStarted();
    status('已发送CarPlay参数，等待iPhone网络连接');
  };
  function setAttempt(fps){
    config.main.fps=fps;
    fallback=new FrameRateFallback(fps,next=>{
      if(stopping||receivedVideo)return;
      if(!links.has(primaryLink)||!accessory?.authenticated){
        status('帧率回退失败，请重新启动接收','有线交接通道已关闭，请选择60fps后重新启动接收。');
        stop();
        return;
      }
      const previous=[...sessions];
      sessions.clear();
      active=undefined;
      for(const stack of previous)stack.stop();
      handoffSent=false;
      setAttempt(next);
      send({type:'requested-fps',requested:settings.fps,attempt:next});
      clearTimeout(deadline);
      deadline=setTimeout(()=>{status('有线CarPlay等待视频超时');stop();},45000);
      startSession();
    });
  }
  setAttempt(settings.fps);
  function wireIap(stream, primary) {
    const link=new IapLink(stream,{initiate:true,zeroAck:true});
    const linkGeneration=Math.max(1,core.generationNumber);
    const linkTransport=primary?'iap-rfcomm':'iap-tunnel';
    const linkKey=`${linkGeneration}:${linkTransport}`;
    if(primary)primaryLink=link;
    links.add(link);
    iapLinks.set(linkKey,link);
    const facade=new EventEmitter();
    facade.send=bytes=>link.send(bytes);
    facade.close=()=>link.close();
    const handler=new Accessory(facade,signer,identityConfig,{bootstrap:false,benchScenario:core.enabled,testBenchMfiMode:plan.mfiMode});
    handler.on('bench-observation',event=>{
      if(event?.name)core.observe(String(event.name),{...event,generation:linkGeneration,transport:linkTransport});
    });
    handler.on('test-bench-event',event=>core.emitProfileEvent(event));
    handler.on('status',()=>{
      if(!handler.authenticated)return;
      activeLink=link;
      if(primary){link.send(csm(0xae03,[param(0,u16(500)),param(1,Buffer.from([1]))]));startSession();}
    });
    handler.on('now-playing',value=>playing?.apply(value));
    link.on('file',value=>playing?.file(value));
    handler.on('failed',()=>{if(primary&&!handoffSent&&!stopping){status('iPhone有线CarPlay认证失败');stop();}});
    link.on('transport-closed',()=>{
      links.delete(link);iapLinks.delete(linkKey);handler.close();
      if(primary&&!handoffSent&&!stopping){status('iPhone有线控制服务提前断开');stop();}
    });
    link.on('csm',(id,parameters)=>{
      if(id===0x1d00){link.send(wiredIdentity(identityConfig,usb.usbMuxInterface));return;}
      if(id===0x4300){
        if(primary){const value=fields(parameters.get(0)||Buffer.alloc(0)).get(0);available=value?.length===1&&value[0]===1;startSession();}
        return;
      }
      if(![0x5702,0x4e0d,0x4e0e].includes(id))facade.emit('csm',id,parameters);
    });
    instrumentIapLink(link,{adapter:faults,generation:linkGeneration,transport:linkTransport,observe:(name,fields={})=>core.observe(name,fields)});
    return handler;
  }
  accessory=wireIap(bridge.stream,true);
  setIapRelayFactory(()=>{
    let protocol;
    const relay=new Duplex({read(){},write(bytes,_encoding,cb){protocol.push(Buffer.from(bytes));cb();}});
    protocol=new Duplex({read(){},write(bytes,_encoding,cb){relay.push(Buffer.from(bytes));cb();}});
    relay.once('close',()=>protocol.destroy());
    wireIap(protocol,false);
    return relay;
  });

  listener=createControlServer(socket=>{
    if (active || sessions.size>=4) {socket.destroy();return;}
    const stackGeneration=++generation;
    core.setGeneration(stackGeneration);
    controlSockets.set(stackGeneration,socket);
    installBenchSocketFault(socket,faults,stackGeneration);
    const {stack,config:stackConfig}=core.createStack(stackGeneration);
    sessions.add(stack);
    socket.on('close',()=>{
      controlSockets.delete(stackGeneration);
      core.observe('transport.closed',{generation:stackGeneration,transport:'rtsp-control',direction:'in'});
      core.observe('session.closed',{generation:stackGeneration,transport:'rtsp-control',direction:'in'});
    });
    core.observe('session.generation.started',{generation:stackGeneration,transport:'rtsp-control',direction:'in'});
    stack.on('bench-observation',event=>core.observe(String(event.name||'rtsp.setup.completed'),{...event,generation:stackGeneration}));
    const handle=stack._handle.bind(stack);
    stack._handle=async(request,session)=>{
      if ((!handoffSent || !session.pairVerify.verified) &&
        (['SETUP','RECORD','SET_PARAMETER'].includes(request.method)||request.path.endsWith('/command')))return {status:403};
      return handle(request,session);
    };
    stack.deviceFilter=id=>{
      const normalized=value=>String(value).replace(/[:-]/g,'').toUpperCase();
      return typeof id==='string'&&/^(?:[a-f0-9]{2}[:-]){5}[a-f0-9]{2}$/i.test(id)&&
        normalized(id)===normalized(bridge.phoneDeviceId)&&acceptAuthenticatedPeer(socket.remoteAddress);
    };
    let videoConfig;
    const configure = data=>send({type:'video-config',generation:gate.configure(data),data,width:stackConfig.main.widthPixels,height:stackConfig.main.heightPixels});
    stack.on('record-written',()=>{
      if(!recordWrittenAt)recordWrittenAt=Date.now();
      if(pendingResetMs!==undefined){
        const delayMs=pendingResetMs;
        pendingResetMs=undefined;
        clearTimeout(resetTimer);
        resetTimer=setTimeout(()=>stop(),Math.max(0,delayMs));
        resetTimer.unref?.();
      }
    });
    stack.on('test-bench-event',event=>core.emitProfileEvent(event));
    stack.on('host-screen-suspended',()=>{
      if(!plan.mainScreenHandoff||stopping||active!==stack)return;
      screenSuspended=true;recoveryAwaitingFrame=false;
      clearTimeout(videoRecovery);clearTimeout(desktopTimer);
      status('当前在模拟车机桌面，控制/音频继续保持');
      desktopTimer=setTimeout(()=>{
        if(screenSuspended&&!stopping&&active===stack){
          core.emitProfileEvent({code:'main-screen-desktop-resident',durationMs:plan.desktopResidenceMs});
          status('车机桌面已驻留超过10秒，会话仍保持');
        }
      },plan.desktopResidenceMs??10000);
      desktopTimer.unref?.();
    });
    stack.on('test-bench-fault',fault=>{
      if(plan.rebootAfterRecordMs===undefined)return;
      const elapsed=recordWrittenAt?Date.now()-recordWrittenAt:0;
      const delayMs=Math.max(0,plan.rebootAfterRecordMs-elapsed);
      core.emitProfileEvent({code:'receiver-reboot-scheduled',kind:fault.kind,recordElapsedMs:elapsed,delayMs});
      clearTimeout(resetTimer);
      resetTimer=setTimeout(()=>stop(),delayMs);
      resetTimer.unref?.();
    });
    stack.setAudioActive(false);
    stack.on('session-active',()=>{
      if(!stack.hasVerifiedSession||(active&&active!==stack)){socket.destroy();return;}
      active=stack;
      for(const other of sessions)if(other!==stack)other.stop();
      if(videoConfig)configure(videoConfig);
      stack.setAudioActive(true);
    });
    stack.on('video-config',data=>{videoConfig=data;if(active===stack)configure(data);});
    stack.on('video-frame',data=>{
      if(active!==stack||!stack.hasVerifiedSession)return;
      receivedFrames++;
      clearTimeout(videoRecovery);
      if(recoveryAwaitingFrame){
        recoveryAwaitingFrame=false;
        core.emitProfileEvent({code:'main-screen-video-first-frame'});
      }
      if(!receivedVideo){receivedVideo=true;clearTimeout(deadline);fallback.videoStarted();status('正在接收CarPlay视频');send({type:'connected'});}
      gate.push(data,Number(process.hrtime.bigint()/1000n));
    });
    stack.on('error',()=>{if(active===stack){status('有线CarPlay会话异常');stop();}else socket.destroy();});
    stack.on('video-ended',()=>{
      if(!receivedVideo||active!==stack)return;
      gate.recover('reconnect');
      clearTimeout(videoRecovery);
      if(plan.mainScreenHandoff&&plan.suspendVideoRecovery&&screenSuspended){
        status('当前在模拟车机桌面，控制/音频继续保持');
        return;
      }
      videoRecovery=setTimeout(()=>{status('视频通道恢复超时');stop();},8000);
    });
    const ended=()=>{
      sessions.delete(stack);
      if(active!==stack)return;
      active=undefined;
      if(!receivedVideo&&config.main.fps>60){fallback.failed();return;}
      stop();
    };
    stack.on('session-ended',ended);
    stack.on('connection-closed',ended);
    stack.on('host-ui-requested',()=>{if(active===stack)send({type:'show-settings'});});
    stack.attachSocket(socket);
  });
  listener.on('error',()=>{status('无法在iPhone USB网卡上启动接收');stop();});
  listener.listen({host:scope.address,port:config.port},()=>{
    listening=true;
    send({type:'started',requested:settings.fps});
    status(`有线接收已就绪（${plan.id}）`,'USB NCM control listener ready');
    startSession();
    try{
      discovery=require('./usb-discovery.cjs').startDiscovery(scope,
        {deviceId:config.deviceId,pi:identity.pairingId,pk:identity.pkHex,btMac:usb.mac},
        bridge.phoneDeviceId,()=>!stopping&&!active,()=>{},acceptVerifiedPeer);
    }catch {send({type:'diagnostic',status:'连接诊断：USB网络发现未启动'});}
  });
  deadline=setTimeout(()=>{status('有线CarPlay等待视频超时');stop();},45000);
  metrics=setInterval(()=>{
    gate.tick();
    send({type:'metrics',requested:settings.fps,attempt:config.main.fps,receivedFps:receivedFrames});
    receivedFrames=0;
    send({type:'position',positionMs:playing.position()});
  },1000);
}

function mainScreenHandoff(action,strict){
  if(!core?.mainScreenHandoff)return;
  if(action==='take'){active?.takeMainScreen();return}
  const requested=active?.requestCarPlayUi(strict)===true;
  if(!requested)return;
  screenSuspended=false;recoveryAwaitingFrame=true;
  clearTimeout(desktopTimer);
  clearTimeout(videoRecovery);
  status('已发送 requestUI，等待手机恢复主屏视频');
  videoRecovery=setTimeout(()=>{
    if(recoveryAwaitingFrame&&!stopping){
      status('requestUI 后未收到视频首帧');
      stop();
    }
  },core.requestUiRecoveryMs);
  videoRecovery.unref?.();
}

process.on('message',async msg=>{
  if(msg?.command==='start'){
    generation=0;recordWrittenAt=0;pendingResetMs=undefined;core=undefined;faults=undefined;screenReturnTimer=undefined;
    controlSockets.clear();iapLinks.clear();
    begin(msg.settings).catch(error=>{
      if(!stopping)status('有线CarPlay启动失败',String(error?.message||error).slice(0,512));
      stop();
    });
    return;
  }
  if(msg?.command==='stop'){stop();return}
  try{
    const handled=await handleCommonReceiverCommand(msg,{
      getActive:()=>active,
      getVideoOwner:()=>active,
      getSessions:()=>sessions,
      getVideoGate:()=>gate,
      getFaults:()=>faults,
      getSettings:()=>settings,
      getGeneration:()=>generation,
      observe:(name,fields={})=>core?.observe(name,fields),
      supportsMainScreenHandoff:()=>core?.mainScreenHandoff===true,
      mainScreenHandoff,
      screenReturned:accepted=>{screenReturnTimer=undefined;if(accepted)active?.forceMainKeyframe()},
      trackScreenReturnTimer:timer=>{clearTimeout(screenReturnTimer);screenReturnTimer=timer},
      seek:positionMs=>{if(playing?.seek(positionMs))accessory?.seek(Math.round(playing.state.positionMs))},
      microphone:(id,data,samples)=>micPacket(id,data,samples)
    });
    if(handled)return;
  }catch(error){
    if(!stopping)status('有线CarPlay控制命令失败',String(error?.message||error).slice(0,512));
    stop();
  }
});
process.on('disconnect',stop);
process.on('uncaughtException',()=>{
  if(!stopping)status('有线CarPlay接收进程异常');
  stop();
});
