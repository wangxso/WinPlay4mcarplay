'use strict';
const $=id=>document.getElementById(id);
let config,running=false,toastTimer,artUrl='',playing={},locale='zh-CN',updateState={},displayItems=[],displayLoading=true,displayRequest=0,displaySaveRequest=0,resolutionChoice,networkRequest=0,networkReadRequest=0,networkReadBusy=false,mediaFormat,displayError='',displayDraft,lastReceiverStatus='';
const logs=[],pendingSaves=new Set(),networkEdits=new Map();
let networkInfo=null,networkBusy=false,benchLastResult='',benchVideoObservation=null,benchEvents=[],vehicleProfiles=[];
let scenarioBenchScenario=null,scenarioBenchEvents=[],scenarioBenchStatus={},scenarioBenchLive=false,scenarioBenchControlApi=null;
let platformInfo={receiverSupported:true,features:{}};
const LOG_LIMIT=1000,LOG_CAP=1200,SCENARIO_BENCH_LIMIT=1000,SCENARIO_BENCH_CAP=1200,BENCH_EVENT_LIMIT=200,BENCH_EVENT_CAP=240;
const BENCH_LIFECYCLE_EVENTS=new Set(['step.completed','step.failed','run.timeout','run.stopped']);
const uiDiagnostics={scenarioEvents:0,scenarioRenders:0,scenarioStepsRebuilds:0,scenarioLastRenderMs:0,logRenders:0,logLastRenderMs:0,benchRenders:0,benchLastRenderMs:0,strictRenders:0,strictLastRenderMs:0};
let currentPage='connection',strictConformanceSummary,strictConformanceReportPath='',renderScheduler=null,vehicleProfileRenderKey='';
window.__winplayUiDiagnostics=uiDiagnostics;
const t=source=>WinPlayI18n.translate(source,config?.language||'system',locale);
function receiverPlatformSupported(){return platformInfo.receiverSupported!==false}
function formatText(source,values={}){return t(source).replace(/\{(\w+)\}/g,(_,key)=>String(values[key]??''))}
function resultDetail(source){return source.split('；').map(t).join(WinPlayI18n.resolveLanguage(config?.language||'system',locale)==='en'?'; ':'；')}
function text(id,source,values){const node=$(id);node.dataset.i18n=source;node._translationValues=values;node._resultDetail=undefined;node.textContent=formatText(source,values)}
function literal(id,value){const node=$(id);delete node.dataset.i18n;node._translationValues=undefined;node.textContent=value}
function applyLanguage(){
  document.documentElement.lang=WinPlayI18n.resolveLanguage(config?.language||'system',locale);
  document.querySelectorAll('[data-i18n]').forEach(node=>{node.textContent=formatText(node.dataset.i18n,node._translationValues)+(node._resultDetail?'\n'+resultDetail(node._resultDetail):'')});
  for(const [name,attribute] of [['title','title'],['aria','aria-label'],['placeholder','placeholder'],['alt','alt']])document.querySelectorAll('[data-i18n-'+name+']').forEach(node=>node.setAttribute(attribute,t(node.dataset['i18n'+name[0].toUpperCase()+name.slice(1)])));
  document.querySelectorAll('option[data-device-label]').forEach(option=>{option.textContent=option.dataset.deviceLabel+(option.dataset.annotation?' · '+t(option.dataset.annotation):'')});
  updateDisplaySummary();renderUpdates();renderLogs();renderMediaFormat();renderNetwork();renderBench();renderReceiverBackend();
}
function toast(source){text('toast',source);$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,4500)}
async function call(op,arg){const result=await winplay.call(op,arg);if(!result.ok&&result.code!=='display-save-superseded')toast(result.error);return result}
function theme(dark){document.body.classList.toggle('dark',dark)}
function fieldKey(key){return config.wirelessMode==='lan'?({ssid:'lanSsid',password:'lanPassword',channel:'lanChannel',networkInterface:'lanNetworkInterface'}[key]||key):key}
function invalidateNetworkRead(key){++networkReadRequest;const field=fieldKey(key);networkEdits.set(field,(networkEdits.get(field)||0)+1);if(key==='networkInterface')++networkRequest}
function bindNetworkEditing(){for(const key of ['ssid','password','channel','networkInterface','lanAccessPointMac'])for(const type of ['input','change'])$(key).addEventListener(type,()=>invalidateNetworkRead(key))}
function renderWired(info={}){
  const labels={idle:'等待检测USB设备',detecting:'正在检测iPhone…',ready:'已检测到iPhone','not-found':'未检测到iPhone',multiple:'检测到多台iPhone','driver-required':'USB网卡未就绪',error:'USB连接不可用'};
  text('wired-status',labels[info.status]||labels.idle);
  selected($('targetUsb'),(info.devices||[]).map(d=>({value:d.key,label:d.name+'（'+d.suffix+'）'})),config.targetUsb||'','自动（上次连接的iPhone）');
  result('wired-detail',info.detail||'');
  $('refresh-wired').disabled=info.status==='detecting';
}
function connectionFields(){
  const isWired=config.connectionType==='wired';
  const macPlay=typeof platformInfo!=='undefined'&&platformInfo?.receiverBackend==='macplay';
  $('wired-mode').setAttribute('aria-pressed',String(isWired));
  $('wireless-mode').setAttribute('aria-pressed',String(!isWired));
  $('wired-phone').hidden=!isWired;
  $('wireless-phone').hidden=isWired;
  $('wireless-fields').hidden=isWired;
  text('connection-help',macPlay?(isWired?'通过MacPlay接收管线连接USB数据线，无需填写Wi-Fi信息。':'通过蓝牙配对后使用Mac与iPhone共用的Wi-Fi连接。'):(isWired?'通过USB数据线连接，无需填写Wi-Fi信息。':'通过蓝牙配对后使用Wi-Fi连接。'));
  if(!running&&!lastReceiverStatus)text('status-detail',macPlay?(isWired?'用数据线连接并解锁iPhone，首次连接时在手机上确认信任。':'选择局域网并配置Wi-Fi后启动MacPlay接收管线。'):(isWired?'用数据线连接并解锁iPhone，首次连接时在手机上确认信任。':'配置无线网络后启动接收。'));
}
async function refreshConnection(){
  if(!receiverPlatformSupported()){
    networkInfo={mode:config.wirelessMode,selection:{ok:false,code:'PLATFORM_UNSUPPORTED'}};
    renderNetwork();
    return;
  }
  if(config.connectionType==='wired'){const reply=await call('wired-devices');if(reply.ok)renderWired(reply.wired);}
  else await Promise.all([networks(),bluetooth()]);
}
function wirelessFields(){
  const lan=config.wirelessMode==='lan',macPlay=typeof platformInfo!=='undefined'&&platformInfo?.receiverBackend==='macplay';$('wirelessMode').value=config.wirelessMode||'hotspot';
  text('wireless-help',macPlay?'macOS使用MacPlay接收管线。选择现有局域网并填写iPhone所用Wi-Fi的名称、密码和信道；首次配对请在系统蓝牙设置中完成。':lan?'Windows与iPhone连接同一路由器，电脑可使用Wi-Fi或网线，并完成蓝牙配对。访客网络、客户端隔离和企业认证可能阻止连接。':'在Windows设置中开启移动热点，点击“读取当前网络和密码”，并完成iPhone蓝牙配对。信道0表示自动。');
  text('hotspot-settings',lan?'打开定位设置':'打开移动热点');$('lan-bssid').hidden=!lan;
  text('ssid-label',macPlay?'Mac与iPhone共用的Wi-Fi名称（SSID）':lan?'局域网Wi-Fi名称（SSID）':'本机热点名称');text('password-label',lan?'Wi-Fi共享密码':'本机热点密码');
  $('ssid').dataset.i18nPlaceholder=lan?'两端共用的Wi-Fi名称':'Windows移动热点名称';$('ssid').placeholder=t($('ssid').dataset.i18nPlaceholder);
  $('read-network').disabled=networkReadBusy;
  $('channel').min=lan?'1':'0';
  for(const key of ['ssid','password','channel'])$(key).value=config[fieldKey(key)];$('lanAccessPointMac').value=config.lanAccessPointMac||'';
}
function renderNetwork(){
  if(!config)return;const mode=config.wirelessMode,manual=!!config[fieldKey('networkInterface')],info=networkInfo?.mode===mode?networkInfo.selection:null;
  $('network-auto').hidden=!manual;$('refresh-network').disabled=networkBusy;
  const action=$('network-action');action.hidden=true;$('hotspot-settings').hidden=false;
  if(networkBusy||!info){text('network-status','正在检测网络…');text('network-help','WinPlay会自动选择当前模式可用的连接，无需了解网卡名称。');return}
  if(info.ok){
    const label=info.kind==='hotspot'?'移动热点已就绪':info.kind==='wifi'?'Wi-Fi已就绪':'网线连接已就绪';
    text('network-status',manual&&!info.selectionReplaced?'手动选择 · {type}':'自动选择 · {type}',{type:t(label)});
    text('network-help',info.kind==='ethernet'?'已选择“{name}”。请填写iPhone要连接的Wi-Fi名称和密码，启动后在手机上加入同一路由器的Wi-Fi。':info.kind==='hotspot'?'已选择“{name}”。点击“读取当前网络和密码”即可使用Windows热点配置。':'已选择“{name}”。点击“读取当前网络和密码”，并让iPhone连接同一Wi-Fi。',{name:info.name});
    return;
  }
  const code=info.code;
  if(code==='PLATFORM_UNSUPPORTED'){
    text('network-status','当前平台不支持接收');
    text('network-help','macOS暂不支持CarPlay接收');
    action.hidden=false;action.dataset.operation='settings-network';text('network-action','打开网络设置');
    $('hotspot-settings').hidden=true;
    return;
  }
  text('network-status',code==='HOTSPOT_OFF'?'请先开启移动热点':code==='HOTSPOT_TRANSITION'?'移动热点正在启动':'网络尚未就绪');
  text('network-help',code==='LAN_NOT_READY'?(manual?'所选网卡当前不可用，可点击“恢复自动选择”，或先连接Wi-Fi/插入网线再重新检测。':'请先让电脑连接Wi-Fi或插入网线，再点击“重新检测”。'):code==='HOTSPOT_OFF'?'请在Windows设置中开启移动热点，回到WinPlay后会重新检测，无需手动选择共享网卡。':info.error||'暂时无法读取网络状态，请点击“重新检测”。');
  action.hidden=false;action.dataset.operation=mode==='hotspot'?'settings-hotspot':'settings-network';text('network-action',mode==='hotspot'?'打开移动热点':'打开网络设置');
  $('hotspot-settings').hidden=mode==='hotspot';
}
function applyPlatformSupport(info){
  platformInfo=info||platformInfo;
  renderReceiverBackend();
  if(receiverPlatformSupported()){
    $('platform-notice').hidden=true;
    if(platformInfo.receiverBackend==='macplay')applyMacPlayControls();
    return;
  }
  $('platform-notice').hidden=false;
  text('platform-notice-detail',platformInfo.receiverSupportReason||'未找到可用MacPlay运行时；请安装MacPlay（1.2.4或更高版本），或执行npm run macplay:fetch。');
  text('start','当前平台不支持接收');$('start').disabled=true;
  text('status','当前平台不支持接收');text('status-detail','macOS可查看显示与音频设置、运行离线台架；实时CarPlay接收请使用MacPlay。');
  text('side-status','当前平台不支持接收');
  text('connection-help','macOS可查看显示与音频设置、运行离线台架；实时CarPlay接收请使用MacPlay。');
  text('wireless-help','macOS可查看显示与音频设置、运行离线台架；实时CarPlay接收请使用MacPlay。');
  text('wired-status','macOS不支持USB CarPlay');
  selected($('targetBluetooth'),[],'','macOS蓝牙桥接不可用');
  for(const id of ['wired-mode','wireless-mode','targetBluetooth','refresh-bt','autoStartUsb','autoReconnect','wirelessMode','ssid','password','channel','networkInterface','lanAccessPointMac','read-network','refresh-network','network-auto','hotspot-settings'])$(id).disabled=true;
  networkInfo={mode:config.wirelessMode,selection:{ok:false,code:'PLATFORM_UNSUPPORTED'}};networkBusy=false;renderNetwork();
}
function renderReceiverBackend(){
  const select=$('receiverBackend');if(!config||!select)return;
  const preference=config.receiverBackend||'auto',options=new Map((platformInfo.backendOptions||[]).map(item=>[item.id,item]));
  select.value=preference;
  for(const option of select.options||[]){
    if(option.value==='auto'){option.disabled=false;continue}
    const info=options.get(option.value);option.disabled=!info?.available;option.title=info?.reason||'';
  }
  if(!receiverPlatformSupported()){
    text('receiver-backend-help','所选接收端后端在当前系统不可用。');
    return;
  }
  if(platformInfo.receiverBackend==='windows')text('receiver-backend-help','使用Windows原生蓝牙、Wi-Fi、USB和系统媒体管线。');
  else if(platformInfo.receiverBackend==='macplay')text('receiver-backend-help','使用MacPlay接收管线；CarPlay画面显示在MacPlay原生窗口。');
  else text('receiver-backend-help','自动选择当前系统可用的接收端。');
}
function applyMacPlayControls(){
  const hotspot=$('wirelessMode')?.querySelector?.('option[value="hotspot"]');
  if(hotspot)hotspot.disabled=true;
  if(config.wirelessMode!=='lan')config.wirelessMode='lan';
  $('wirelessMode').value='lan';
  text('connection-help',config.connectionType==='wired'?'通过MacPlay接收管线连接USB数据线，无需填写Wi-Fi信息。':'通过蓝牙配对后使用Mac与iPhone共用的Wi-Fi连接。');
  text('wireless-help','macOS使用MacPlay接收管线。选择现有局域网并填写iPhone所用Wi-Fi的名称、密码和信道；首次配对请在系统蓝牙设置中完成。');
  text('ssid-label','Mac与iPhone共用的Wi-Fi名称（SSID）');
  text('password-label','Wi-Fi共享密码');
  $('ssid').dataset.i18nPlaceholder='两端共用的Wi-Fi名称';
  $('ssid').placeholder=t($('ssid').dataset.i18nPlaceholder);
  $('hotspot-settings').hidden=false;
  text('hotspot-settings','打开定位设置');
}
function state(active){running=active;$('running-actions').hidden=!active;$('show-video').disabled=true;text('start',active?'应用并重新连接':'启动接收');if(!active)$('fps-fallback').hidden=true;text('side-status',active?'接收中':'未连接');$('side-dot').classList.toggle('connected',active);if(config)renderBench()}
function selected(select,items,value,empty){
  select.replaceChildren();if(empty){const option=document.createElement('option');option.value='';option.dataset.i18n=empty;option.textContent=t(empty);select.append(option)}
  for(const item of items){const option=document.createElement('option');option.value=String(item.value);if(item.translate){option.dataset.i18n=item.label;option.textContent=t(item.label)}else{option.dataset.deviceLabel=item.label;option.dataset.annotation=item.annotation||'';option.textContent=item.label+(item.annotation?' · '+t(item.annotation):'')}select.append(option)}
  if(!items.some(i=>String(i.value)===String(value))&&value!==''&&value!==0){const option=document.createElement('option');option.value=String(value);option.dataset.i18n='已保存设备（暂未检测到）';option.textContent=t(option.dataset.i18n);select.append(option)}select.value=String(value);
}
async function networks(){
  const request=++networkRequest,mode=config.wirelessMode,key=fieldKey('networkInterface');networkBusy=true;renderNetwork();
  try{
    const r=await winplay.call('networks',{mode});if(request!==networkRequest||mode!==config.wirelessMode)return;
    networkInfo={mode,selection:r.selection||{ok:false,code:'NETWORK_QUERY_FAILED',error:r.error}};
    // Never clear an explicit choice because a device or query is temporarily unavailable.
    selected($('networkInterface'),(r.choices||[]).map(n=>({value:n.name,label:n.name,annotation:n.kind==='hotspot'?(n.ready?'移动热点 · 已就绪':'移动热点 · 未就绪'):n.kind==='wifi'?(n.ready?'Wi-Fi · 已就绪':'Wi-Fi · 未就绪'):(n.ready?'网线连接 · 已就绪':'网线连接 · 未就绪')})),config[key],'自动选择（推荐）');
  }catch{if(request===networkRequest)networkInfo={mode,selection:{ok:false,code:'NETWORK_QUERY_FAILED'}}}
  finally{if(request===networkRequest){networkBusy=false;renderNetwork()}}
}
async function bluetooth(){const r=await call('bluetooth');if(r.ok)selected($('targetBluetooth'),r.devices.map(d=>({value:d.address,label:d.name+'（'+d.address.replace(/:/g,'').slice(-5)+'）'})),config.targetBluetooth,'自动（上次连接的iPhone）')}
function currentDisplay(){const id=displayError?Number($('displayId').value):config?.displayId;return displayItems.find(d=>d.id===id)||displayItems.find(d=>d.primary)}
function updateDisplaySummary(){const item=currentDisplay();if(!item){literal('display-limit','');return}literal('display-limit',t(item.internal?'内建显示器':'外接显示器')+' · '+(item.physicalPixelsAvailable===true&&!displayLoading?item.width+'×'+item.height+t('物理像素'):t('物理像素尚未确认'))+(item.refreshRate?' · '+item.refreshRate+'Hz':'')+(item.widthMm&&item.heightMm?' · '+item.widthMm+'×'+item.heightMm+'mm':''))}
function displayLimits(){
  const item=currentDisplay(),available=!displayLoading&&item?.physicalPixelsAvailable===true,fullScreen=available&&!!config.fullScreen;
  $('width').max=available?item.width:16384;$('height').max=available?item.height:16384;updateDisplaySummary();
  $('strictPixels').checked=available&&!!config.strictPixels;$('strictPixels').disabled=!available||fullScreen;$('fullScreen').checked=fullScreen;$('fullScreen').disabled=!available;
  result('physical-pixels-status',displayLoading?'正在检测屏幕物理像素，确认后可开启严格显示。':available?'':'无法确认屏幕物理像素，严格显示与原生全屏暂不可用；普通窗口可继续使用，点击显示器旁的“刷新”重试。');
  for(const option of $('resolutionPreset').options){if(option.value==='native')option.disabled=!available;else if(/^\d+x\d+$/.test(option.value)){const [w,h]=option.value.split('x').map(Number);option.disabled=available&&(w>item.width||h>item.height)}}
  $('width').disabled=fullScreen;$('height').disabled=fullScreen;if(displayError)return;if(item)$('displayId').value=String(item.id);
  $('width').value=fullScreen?item.width:config.width;$('height').value=fullScreen?item.height:config.height;
  const size=config.width+'x'+config.height,preset=[...$('resolutionPreset').options].some(o=>o.value===size&&!o.disabled);$('resolutionPreset').value=fullScreen?'native':resolutionChoice==='custom'?'custom':preset?size:'custom';$('custom-size').hidden=$('resolutionPreset').value!=='custom';$('request-pixels').textContent=$('width').value+'×'+$('height').value;
}
function syncDisplaySettings(settings){for(const key of ['strictPixels','fullScreen'])if(typeof settings?.[key]==='boolean'){config[key]=settings[key];if(displayDraft&&Object.hasOwn(displayDraft,key))displayDraft[key]=settings[key]}}
async function saveDisplay(values){
  const revision=++displaySaveRequest;values={...displayDraft,...values,resolutionMode:resolutionChoice||'preset'};displayDraft=values;
  const request=call('save',values).then(r=>revision===displaySaveRequest?r:{ok:false,code:'display-save-superseded'});pendingSaves.add(request);
  let r;try{r=await request}finally{pendingSaves.delete(request)}if(r.code==='display-save-superseded')return r;
  if(r.ok){Object.assign(config,values);syncDisplaySettings(r.settings);displayDraft=undefined;displayError='';result('display-error','');displayLimits()}else if(r.code==='physical-pixels-unavailable'){if(displayDraft){delete displayDraft.strictPixels;delete displayDraft.fullScreen}if(resolutionChoice==='native')resolutionChoice=config.resolutionMode;displayLimits()}else{displayError=r.error||'请填写不超过所选屏幕物理分辨率的偶数像素尺寸';result('display-error',displayError)}return r;
}
function applyDisplayCapabilities(r){const draftId=displayError?Number($('displayId').value):null;displayItems=r.items;displayLoading=false;syncDisplaySettings(r.settings);if(!displayError&&!r.items.some(d=>d.id===config.displayId))config.displayId=r.items.find(d=>d.internal)?.id||r.items.find(d=>d.primary)?.id||r.items[0]?.id;selected($('displayId'),r.items.map(d=>({value:d.id,label:d.label+(d.physicalPixelsAvailable===true?' · '+d.width+'×'+d.height:''),annotation:d.primary?'主显示器':''})),draftId??config.displayId);displayLimits()}
async function displays(){const request=++displayRequest;displayLoading=true;displayLimits();try{const r=await call('displays');if(request!==displayRequest)return;applyDisplayCapabilities(r.ok?r:{items:displayItems.map(item=>({...item,physicalPixelsAvailable:false}))})}catch{if(request===displayRequest)applyDisplayCapabilities({items:displayItems.map(item=>({...item,physicalPixelsAvailable:false}))})}}
async function audioDevices(request=false){
  try{if(request){const stream=await navigator.mediaDevices.getUserMedia({audio:true});stream.getTracks().forEach(track=>track.stop())}const list=await navigator.mediaDevices.enumerateDevices();
    selected($('outputDevice'),list.filter(d=>d.kind==='audiooutput'&&d.deviceId!=='default'&&d.deviceId!=='communications').map((d,i)=>({value:d.deviceId,label:d.label||'输出设备'+(i+1),translate:!d.label})),config.outputDevice,'系统默认设备');
    selected($('inputDevice'),list.filter(d=>d.kind==='audioinput'&&d.deviceId!=='default'&&d.deviceId!=='communications').map((d,i)=>({value:d.deviceId,label:d.label||'输入设备'+(i+1),translate:!d.label})),config.inputDevice,'系统默认设备');
  }catch{toast('Windows未允许麦克风访问，请检查系统隐私设置')}
}
async function save(key,value){const request=call('save',{[key]:value});pendingSaves.add(request);let r;try{r=await request}finally{pendingSaves.delete(request)}if(!r.ok)return r;config[key]=value;if(key==='theme')theme(value==='dark'||value==='system'&&(await winplay.call('state')).dark);if(key==='language')applyLanguage();return r}
function showPage(page){currentPage=page;document.querySelectorAll('.nav').forEach(button=>button.classList.toggle('active',button.dataset.page===page));document.querySelectorAll('.page').forEach(node=>node.hidden=node.id!==page);$('receiver-footer').hidden=page==='about'||page==='donation';if(renderScheduler)renderScheduler.flushVisible()}
document.querySelectorAll('.nav').forEach(button=>button.addEventListener('click',()=>showPage(button.dataset.page)));
function bindPeripherals(){
  const feedback=source=>text('peripheral-feedback',running?source:'接收未启动，操作不会送达iPhone');
  $('voice-button').addEventListener('click',()=>{winplay.input({command:'siri'});feedback('已发送语音按键')});
  const knob=$('knob'),face=$('knob-face'),pressButton=$('knob-press');let angle=0,pressed=false,drag=null;
  function rotate(steps){
    if(!Number.isInteger(steps)||steps===0)return;
    const value=Math.max(-12,Math.min(12,steps));angle=Math.max(-720,Math.min(720,angle+value*15));
    face.style.transform='rotate('+angle+'deg)';knob.setAttribute('aria-valuenow',String(Math.round(angle/15)));
    winplay.input({command:'knob',action:'rotate',steps:value});feedback('已发送旋钮旋转');
  }
  function press(down){
    if(pressed===down)return;pressed=down;pressButton.setAttribute('aria-pressed',String(down));
    winplay.input({command:'knob',action:'press',down});feedback(down?'已按下旋钮':'已释放旋钮');
  }
  $('knob-left').onclick=()=>rotate(-1);$('knob-right').onclick=()=>rotate(1);
  knob.addEventListener('wheel',event=>{event.preventDefault();rotate(event.deltaY<0?1:-1)},{passive:false});
  knob.addEventListener('pointerdown',event=>{
    if(event.button!==0||drag)return;knob.setPointerCapture(event.pointerId);
    const rect=knob.getBoundingClientRect(),x=event.clientX-rect.left-rect.width/2,y=event.clientY-rect.top-rect.height/2;
    drag={id:event.pointerId,angle:Math.atan2(y,x),pending:0};
  });
  knob.addEventListener('pointermove',event=>{
    if(!drag||drag.id!==event.pointerId)return;
    const rect=knob.getBoundingClientRect(),next=Math.atan2(event.clientY-rect.top-rect.height/2,event.clientX-rect.left-rect.width/2);
    let delta=(next-drag.angle)*180/Math.PI;while(delta>180)delta-=360;while(delta<-180)delta+=360;
    drag.angle=next;drag.pending+=delta;const steps=Math.trunc(drag.pending/15);if(steps){drag.pending-=steps*15;rotate(steps)}
  });
  const endDrag=()=>{drag=null};knob.addEventListener('pointerup',endDrag);knob.addEventListener('pointercancel',endDrag);knob.addEventListener('lostpointercapture',endDrag);
  knob.addEventListener('keydown',event=>{
    if(event.key==='ArrowRight'||event.key==='ArrowUp'){event.preventDefault();rotate(1)}
    else if(event.key==='ArrowLeft'||event.key==='ArrowDown'){event.preventDefault();rotate(-1)}
    else if(event.key===' '||event.key==='Enter'){event.preventDefault();press(true)}
  });
  knob.addEventListener('keyup',event=>{if(event.key===' '||event.key==='Enter'){event.preventDefault();press(false)}});
  pressButton.addEventListener('pointerdown',event=>{event.preventDefault();pressButton.setPointerCapture(event.pointerId);press(true)});
  pressButton.addEventListener('pointerup',()=>press(false));pressButton.addEventListener('pointercancel',()=>press(false));
  pressButton.addEventListener('keydown',event=>{if(event.key===' '||event.key==='Enter')press(true)});
  pressButton.addEventListener('keyup',event=>{if(event.key===' '||event.key==='Enter')press(false)});
}
const donationMethods={wechat:'微信支付',alipay:'支付宝',alipayhk:'AlipayHK'};
document.querySelectorAll('.donation-code').forEach(button=>button.addEventListener('click',()=>{
  const method=button.dataset.method;if(!Object.hasOwn(donationMethods,method))return;
  text('donation-title',donationMethods[method]);const img=$('donation-image');img.src='donation/'+method+'.jpg';img.dataset.i18nAlt=donationMethods[method]+'收款码';img.alt=t(img.dataset.i18nAlt);$('donation-dialog').showModal();
}));
$('donation-close').onclick=()=>$('donation-dialog').close();
$('donation-paypal').onclick=()=>call('open-donation-paypal');
function format(ms){const seconds=Math.max(0,Math.floor((ms||0)/1000));return String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0')}
function metadata(s,artChanged){
  playing=s;if(artChanged){if(artUrl)URL.revokeObjectURL(artUrl);artUrl=s.artwork?.length?URL.createObjectURL(new Blob([new Uint8Array(s.artwork)],{type:s.artwork[0]===137?'image/png':'image/jpeg'})):'';$('artwork').hidden=!artUrl;if(artUrl)$('artwork').src=artUrl;else $('artwork').removeAttribute('src')}
  if(s.title)literal('track-title',s.title);else text('track-title','未上报歌名');literal('track-artist',[s.artist,s.album].filter(Boolean).join(' · '));$('seek').max=s.durationMs||1;$('seek').disabled=!s.canSeek||!s.durationMs;position(s.positionMs);
  if('mediaSession' in navigator){if(!navigator.mediaSession.metadata)navigator.mediaSession.metadata=new MediaMetadata();const meta=navigator.mediaSession.metadata;meta.title=s.title;meta.artist=s.artist;meta.album=s.album;if(artChanged)meta.artwork=artUrl?[{src:artUrl,type:s.artwork?.[0]===137?'image/png':'image/jpeg'}]:[];navigator.mediaSession.playbackState=s.playing?'playing':'paused';for(const [name,index] of [['play',1],['pause',2],['previoustrack',5],['nexttrack',4]])navigator.mediaSession.setActionHandler(name,()=>winplay.input({command:'media',index}));try{navigator.mediaSession.setActionHandler('seekto',s.canSeek&&s.durationMs?event=>winplay.input({command:'seek',ms:Math.round(event.seekTime*1000)}):null)}catch{}}
}
function position(ms){$('seek').value=Math.min(playing.durationMs||1,ms||0);$('progress').textContent=format(ms)+' / '+format(playing.durationMs);if(navigator.mediaSession&&playing.durationMs>0){try{navigator.mediaSession.setPositionState({duration:playing.durationMs/1000,position:Math.min(playing.durationMs/1000,Math.max(0,(ms||0)/1000)),playbackRate:1})}catch{}}}
function pushBounded(list,value,limit,cap){list.push(value);if(list.length>cap)list.splice(0,list.length-limit);return value}
function renderLogs(){const started=performance.now();uiDiagnostics.logRenders++;if(logs.length>LOG_CAP)logs.splice(0,logs.length-LOG_LIMIT);if(logs.length)literal('logs',logs.slice(-100).join('\n'));else text('logs','暂无日志');$('open-log').disabled=!logs.length;uiDiagnostics.logLastRenderMs=Math.round((performance.now()-started)*100)/100}
function diagnosticLine(item){return new Date(item.time||Date.now()).toLocaleTimeString()+'  '+item.status+(item.detail?'\n'+item.detail:'')}
function renderUpdates(){
  const value=updateState||{};$('automatic-updates').checked=value.automatic!==false;$('check-updates').disabled=!!value.checking;text('check-updates',value.checking?'正在检查更新…':'检查更新');
  text('update-status',value.status||'尚未检查更新');
  const detail=value.detail||'',missing=value.release&&!value.release.installer;
  $('update-detail').hidden=!detail&&!missing;if(detail||missing)literal('update-detail',t(detail)+(detail&&missing?' · ':'')+(missing?t('没有适合当前架构的安装包'):''));
  $('download-update').hidden=!(value.release?.installer);$('download-update').disabled=!!value.checking;
}
function renderMediaFormat(){if(!mediaFormat)return;const o=mediaFormat;literal('actual-media-format',(o.codec==='pcm'?'PCM/16-bit':o.codec==='aac-lc'?'AAC-LC':o.codec.toUpperCase())+' · '+o.clockRate/1000+'kHz · '+formatText('{channels}声道',{channels:o.channels}))}
function result(id,source,detail=''){text(id,source);const node=$(id);node._resultDetail=detail;if(detail)node.textContent+='\n'+resultDetail(detail);node.hidden=!source&&!detail}
function renderStrictConformance(summary,reportPath=''){
  const started=performance.now();uiDiagnostics.strictRenders++;
  if(!summary){text('strict-conformance-report','等待严格校验事件。');uiDiagnostics.strictLastRenderMs=Math.round((performance.now()-started)*100)/100;return}
  const violations=summary.strictViolations||[];
  const observed=summary.observed||{},video=observed.videoConfigs?.at(-1),audioStreams=observed.audioStreams||[],area=observed.activeViewArea;
  const negotiated=[];
  if(video)negotiated.push(`video ${video.codec} ${video.width??'?'}x${video.height??'?'}`);
  for(const audio of audioStreams)negotiated.push(`${audio.stream} ${audio.codec} ${audio.sampleRate}Hz/${audio.channels}ch`);
  if(area)negotiated.push(`ViewArea ${area.index}: ${area.width}x${area.height}`);
  const drift=summary.metrics?.maxAudioClockDriftMs;
  const recovery=summary.metrics?.screenRecoveryFirstFrameMs;
  const decodedRecovery=summary.metrics?.screenRecoveryDecodedFrameMs,recoveryImage=summary.metrics?.screenRecoveryImage;
  const lines=[`${summary.passed?'通过':'违规'} · ${summary.profileId} · ${summary.evidenceStatus}`,`首帧 ${summary.metrics?.firstFrameMs??'—'} ms · 握手 ${summary.metrics?.handshakeMs??'—'} ms · IDR ${summary.metrics?.forceKeyFrameResponseMs?.join(', ')||'—'} ms`,`触控回环 ${summary.metrics?.touchRoundTripMs?.join(', ')||'—'} ms · /feedback 抖动 ${summary.metrics?.feedbackJitterMs?.join(', ')||'—'} ms`,...violations.map(item=>`${item.code}: ${item.message}${item.actual!==undefined?` (actual ${item.actual}, expected ${item.expected})`:''}`)];
  lines.splice(3,0,`Screen recovery first frame: ${recovery===undefined?'waiting':`${recovery} ms`} raw · ${decodedRecovery===undefined?'decoded waiting':`decoded ${decodedRecovery} ms`}`,`Screen image: ${recoveryImage?`${recoveryImage.nonBlack?'non-black':'black'} ${recoveryImage.nonBlackPixels}/${recoveryImage.sampledPixels} samples (${recoveryImage.source})`:'waiting'}`,`Negotiated: ${negotiated.join(' · ')||'waiting for stream setup'}`,`Audio clock drift: ${drift===undefined?'waiting':`${drift} ms`} · A/V offset ${summary.metrics?.maxAvSyncOffsetMs??'waiting'} ms`);
  if(reportPath)lines.push(`报告：${reportPath}`);
  literal('strict-conformance-report',lines.join('\n'));
  uiDiagnostics.strictLastRenderMs=Math.round((performance.now()-started)*100)/100;
}
function renderBench(){
  if(!config||!$('bench-profile'))return;
  const started=performance.now();uiDiagnostics.benchRenders++;
  const profile=config.testBenchProfile||'off';$('bench-profile').value=profile;
  renderVehicleProfile(profile);
  $('bench-carletter-options').hidden=profile!=='carletter-mrkkoo';$('bench-reset-mfi').hidden=profile!=='vw3161-mfi';$('bench-chery-geometry').hidden=profile!=='chery-149';$('bench-mbux-controls').hidden=profile!=='mbux-main-screen';
  $('bench-crash-iaplink').checked=config.testBenchCrashIapLink!==false;$('bench-crash-tunnel').checked=config.testBenchCrashTunnel130!==false;
  $('bench-mbux-strict').checked=config.testBenchStrictMbux!==false;$('bench-mbux-take').disabled=!running;$('bench-mbux-request').disabled=!running;
  const descriptions={
    off:'普通接收端保留WinPlay默认身份、显示和协议行为，不启用故障注入。',
    'carletter-mrkkoo':'模拟#223的CarLetter身份、475.8.2版本、1200×1672竖屏和无车机音频输出。启用的探测项会在RECORD后650毫秒模拟接收端复位。',
    'vw3161-mfi':'模拟#230的Volkswagen / VW3161身份。首轮在收到32字节挑战时停止确认；后续启动只接受20字节挑战，用于检查跨连接轮换。',
    'wide-2560x1200':'向发送端报告2560×1200主屏几何，用于回归#127及PR #129的超1920长边尺寸协商。WinPlay本地窗口仍按电脑显示器适配。',
    'chery-149':'\u6a21\u62df mcarplay #149\uff1a/info \u58f0\u660e CHERY / Tiggo / 320.17.7 \u4e0e 1280\u00d7720@30\uff1bSETUP \u7701\u7565 viewAreas\uff0ciAP2 \u8eab\u4efd\u4fdd\u6301 WinPlay\u3002',
    'mbux-main-screen':'模拟 MERCEDES_MB_E 台架身份：/info 返回 Mercedes-Benz / MB_E-P-4 / 480.7.4；检查 changeModes、type=110 TEARDOWN、桌面驻留和 requestUI 重进。',
  };
  text('bench-description',descriptions[profile]||descriptions.off);
  let progress='普通WinPlay接收端正在使用。';
  if(profile==='carletter-mrkkoo')progress='发送端连接后，观察是否发出iAPLINK或type-130探测；触发后WinPlay会主动断开以模拟车机复位。';
  if(profile==='vw3161-mfi')progress=config.testBenchMfi20Accepted?'已接受20字节挑战；连接出画后可确认本轮完成。':config.testBenchMfi32SilentSeen?'已复现32字节静默。重新启动WinPlay并再次连接，台架将只接受20字节挑战。':'等待首轮32字节挑战；观察静默后重新启动WinPlay，检查下一轮是否改用20字节。';
  if(profile==='wide-2560x1200')progress='接收端当前会在/info声明2560×1200。检查发送端请求尺寸、CarWith返回尺寸与WinPlay实际解码尺寸。';
  if(profile==='chery-149')progress="使用 mcarplay 共存调试包记录：宽屏布局请求 1920×720、实际源 SPS 与发出的 VideoConfig 1280×720；WinPlay 显示实际解码尺寸。在 1920×720 测试画布点左、中、右核对触控。";
  if(profile==='mbux-main-screen'){
    const reversedBenchEvents=[...benchEvents].reverse();
    const stages=[
      ['mbux-change-modes-result','changeModes 200+bplist 校验通过',event=>event.ok===true],
      ['mbux-mode-screen-2','modesChanged(screen=2)',()=>true],
      ['mbux-main-screen-torn-down','收到 TEARDOWN type=110',()=>true],
      ['mbux-video-tcp-closed','旧视频 TCP 已关闭',()=>true],
      ['mbux-desktop-10s','桌面驻留超过10秒且会话仍在',()=>true],
      ['mbux-request-ui-result','requestUI 已发送',event=>event.ok===true],
      ['mbux-mode-screen-1','modesChanged(screen=1)',()=>true],
      ['mbux-main-screen-setup','新 SETUP type=110（session 保持，无需重复 RECORD）',event=>event.recordAlreadyEstablished===true],
      ['mbux-video-tcp-connected','新视频 TCP 已连接',()=>true],
      ['mbux-video-config','新视频配置已到达',()=>true],
      ['mbux-video-first-frame','新视频首帧已到达',()=>true]
    ];
    progress=stages.map(([code,label,passed])=>{const event=reversedBenchEvents.find(item=>item.code===code);return (event?(passed(event)?'✓ ':'✕ '):'○ ')+label}).join('\n');
    $('bench-progress').classList.toggle('bench-warning',stages.some(([code,_label,passed])=>{const event=reversedBenchEvents.find(item=>item.code===code);return !!event&&!passed(event)}));
  }else $('bench-progress').classList.remove('bench-warning');
  text('bench-progress',progress);$('bench-last-event').hidden=!benchLastResult;$('bench-last-event').classList.toggle('bench-warning',benchEvents.at(-1)?.ok===false);if(benchLastResult)literal('bench-last-event',benchLastResult);
  text('bench-mbux-progress',benchEvents.length?benchEvents.slice(-8).map(event=>event.message||event.code).join('\n'):'等待连接与台架事件；首次画面正常后，点“模拟主页键 / 收回主屏”。');$('bench-mbux-progress').hidden=profile!=='mbux-main-screen';
  text('bench-chery-observed',benchVideoObservation?'\u5b9e\u9645\u6536\u5230\u7684 AirPlay \u89c6\u9891\uff1a{width}\u00d7{height}':'\u7b49\u5f85\u89e3\u7801\u89c6\u9891\uff1b\u6536\u5230\u540e\u663e\u793a\u5b9e\u9645 AirPlay \u5c3a\u5bf8\u3002',benchVideoObservation||{});
  uiDiagnostics.benchLastRenderMs=Math.round((performance.now()-started)*100)/100;
}
function renderVehicleProfile(profileId){
  const profile=vehicleProfiles.find(item=>item.id===profileId)||vehicleProfiles.find(item=>item.id==='off');
  if(!profile)return;
  const main=profile.displays.find(display=>display.role==='main')||profile.displays[0];
  literal('bench-profile-display',`${main.width}×${main.height} @ ${main.fps}fps${main.dpi?` · ${main.dpi} DPI`:''}${main.viewAreas?.length?` · ${main.viewAreas.length} 个 ViewArea`:''}`);
  literal('bench-profile-input',profile.inputs.join(' · ')||'无');
  literal('bench-profile-audio',profile.audio.join(' · ')||'无');
  const evidenceLabel=profile.evidenceStatus==='synthetic-template'?'合成模板':profile.evidenceStatus==='captured'?'实车采集':'项目回归画像';
  literal('bench-profile-evidence',profile.reference?`${evidenceLabel} · ${profile.reference}`:evidenceLabel);
  text('bench-profile-notes',profile.notes||'');
  const areas=$('bench-view-area'),areasKey=profile.id+'|'+main.width+'x'+main.height+'|'+JSON.stringify(main.viewAreas||[]);
  if(areasKey!==vehicleProfileRenderKey){vehicleProfileRenderKey=areasKey;areas.replaceChildren();for(const [index,area] of (main.viewAreas||[]).entries())areas.add(new Option(`ViewArea ${index+1} · ${main.width-area.left-area.right}×${main.height-area.top-area.bottom} (${area.left},${area.top})`,String(index)))}
  areas.disabled=!scenarioBenchLive||scenarioBenchStatus.state!=='running'||areas.options.length<2;
  $('bench-apply-view-area').disabled=areas.disabled;
  for(const id of ['bench-borrow-screen','bench-audio-nav','bench-audio-call','bench-audio-radio','bench-audio-return'])$(id).disabled=!scenarioBenchLive||scenarioBenchStatus.state!=='running';
  $('strict-conformance').checked=config?.strictConformance===true;
}
async function loadVehicleProfiles(){
  const reply=await call('bench-list-profiles');if(!reply.ok)return;
  vehicleProfiles=reply.profiles||[];const select=$('bench-profile');select.replaceChildren();
  for(const profile of vehicleProfiles){const main=profile.displays.find(item=>item.role==='main')||profile.displays[0];const evidence=profile.evidenceStatus==='synthetic-template'?'合成模板':'回归';select.add(new Option(`${profile.label} · ${main.width}×${main.height} · ${evidence}`,profile.id))}
  if(!vehicleProfiles.some(profile=>profile.id===config?.testBenchProfile))config.testBenchProfile='off';
  renderBench();
}
function applyScenarioBenchStatus(statusValue){
  if(!statusValue)return;
  scenarioBenchStatus=statusValue;
  if(Object.hasOwn(statusValue,'live'))scenarioBenchLive=statusValue.live===true;
}
let scenarioBenchStepsKey='';
function renderScenarioBenchSteps(status){
  const steps=scenarioBenchScenario?.steps||[];
  const key=JSON.stringify([scenarioBenchScenario?.id||'',status.state||'',status.completedSteps||[],status.failedSteps||[],steps.map(step=>[step.id,step.manual===true,step.when||''])]);
  if(key===scenarioBenchStepsKey)return;
  scenarioBenchStepsKey=key;uiDiagnostics.scenarioStepsRebuilds=(uiDiagnostics.scenarioStepsRebuilds||0)+1;
  const container=$('scenario-bench-steps');container.replaceChildren();
  for(const step of steps){
    const row=document.createElement('div');row.className='scenario-bench-step';const info=document.createElement('div');const name=document.createElement('strong');name.textContent=step.id;const detail=document.createElement('small');detail.textContent=step.manual?'手动触发':`等待阶段：${step.when}`;info.append(name,detail);row.append(info);
    if(step.manual){const button=document.createElement('button');const done=(status.completedSteps||[]).includes(step.id)||(status.failedSteps||[]).includes(step.id);button.textContent=done?'已触发':'触发';button.disabled=status.state!=='running'||done;button.onclick=async()=>{const reply=await call('bench-trigger-step',{stepId:step.id});if(reply.ok)renderScenarioBench(reply.status)};row.append(button)}container.append(row);
  }
}
function renderScenarioBench(statusValue){
  const node=$('scenario-bench-id');if(!node)return;
  const started=performance.now();uiDiagnostics.scenarioRenders++;
  applyScenarioBenchStatus(statusValue);
  const status=scenarioBenchStatus;
  text('scenario-bench-id',scenarioBenchScenario?.id||'尚未加载场景');
  $('scenario-bench-status').textContent=status.state||'空闲';
  $('scenario-bench-complete').disabled=status.state!=='running';$('scenario-bench-stop').disabled=status.state!=='running';$('scenario-bench-evidence').disabled=!status.runId;
  $('scenario-bench-replay').disabled=!scenarioBenchScenario?.hasReplay||status.state==='running';$('scenario-bench-live').disabled=!scenarioBenchScenario||status.state==='running';
  $('scenario-bench-network-cancelled').disabled=status.state!=='running';
  for(const id of ['bench-borrow-screen','bench-apply-view-area','bench-audio-nav','bench-audio-call','bench-audio-radio','bench-audio-return','bench-apply-network','bench-drop-packets','bench-jitter','bench-rst'])$(id).disabled=!scenarioBenchLive||status.state!=='running';
  if(scenarioBenchControlApi)literal('scenario-bench-api',`${scenarioBenchControlApi.url}\nBearer ${scenarioBenchControlApi.token}`);else text('scenario-bench-api','启动实时场景后显示本机 API 地址和访问令牌。');
  renderScenarioBenchSteps(status);
  const trace=$('scenario-bench-trace'),lines=scenarioBenchEvents.slice(-80).map(event=>`${String(event.sequence??'').padStart(4,'0')}  +${event.atMs??0}ms  gen=${event.generation??0}  ${event.name}${event.result?` [${event.result}]`:''}`).join('\n');
  if(trace.textContent!==lines)trace.textContent=lines;
  trace.scrollTop=trace.scrollHeight;
  uiDiagnostics.scenarioLastRenderMs=Math.round((performance.now()-started)*100)/100;
}
async function loadScenarioChoices(){const reply=await call('bench-list-scenarios');if(!reply.ok)return;const select=$('scenario-bench-select');select.replaceChildren(new Option('选择场景',''));for(const item of reply.scenarios||[])select.add(new Option(item.label,item.id))}
async function runBenchControl(action){const reply=await call('bench-control',action);if(reply.ok){text('bench-control-feedback',reply.message||'控制命令已发送');if(reply.event)pushBounded(scenarioBenchEvents,reply.event,SCENARIO_BENCH_LIMIT,SCENARIO_BENCH_CAP);const state=await call('bench-status');if(state.ok){scenarioBenchScenario=state.scenario;renderScenarioBench(state.status)}}else text('bench-control-feedback',reply.error||'控制命令失败')}
async function loadScenario(op,arg){const reply=await call(op,arg);if(reply.ok){scenarioBenchScenario=reply.scenario;scenarioBenchEvents=[];scenarioBenchStepsKey='';renderScenarioBench({state:'idle'});await loadScenarioChoices();$('scenario-bench-select').value=reply.scenario.id}}
async function configureBench(){
  const reply=await call('configure-test-bench',{profile:$('bench-profile').value,crashIapLink:$('bench-crash-iaplink').checked,crashTunnel130:$('bench-crash-tunnel').checked,strictMbux:$('bench-mbux-strict').checked});
  if(reply.ok){if(config.testBenchProfile!==reply.settings.testBenchProfile){benchVideoObservation=null;benchEvents=[];benchLastResult=''}config={...config,...reply.settings};renderBench()}
}
renderScheduler=WinPlayRenderScheduler.create({
  intervalMs:200,
  isVisible:kind=>kind==='logs'?currentPage==='about':currentPage==='peripheral',
  tasks:{
    logs:renderLogs,
    bench:renderBench,
    scenario:()=>renderScenarioBench(),
    strict:()=>renderStrictConformance(strictConformanceSummary,strictConformanceReportPath)
  }
});
uiDiagnostics.scheduler=renderScheduler.stats;
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&renderScheduler)renderScheduler.flushVisible()});
winplay.on(message=>{
  if(message.type==='wired')renderWired(message.wired);
  if(message.type==='display-capabilities'&&config){++displayRequest;applyDisplayCapabilities(message)}
  if(message.type==='language'){locale=message.locale||locale;if(config){config.language=message.language||'system';$('language').value=config.language;applyLanguage()}}
  if(message.type==='updates'){updateState=message.updates||{};renderUpdates()}
  if(message.type==='close-behavior'){if(config)config.closeBehavior=message.value;$('closeBehavior').value=message.value}
  if(message.type==='appearance')theme(message.dark);
  if(message.type==='reconnect-wait'){state(true);text('side-status','等待自动重连')}
  if(message.type==='starting'){$('lan-guide').hidden=true;if(config?.testBenchProfile==='chery-149'){benchVideoObservation=null;renderBench()}if(config?.testBenchProfile==='mbux-main-screen'){benchEvents=[];benchLastResult='';renderBench()}}
  if(message.type==='bench-profile-reset'){benchVideoObservation=null;benchEvents=[];benchLastResult='';renderBench()}
  if(message.type==='bench-video-size'){benchVideoObservation={width:message.width,height:message.height};renderBench()}
  if(message.type==='lan-guide'){text('lan-guide','电脑正在使用以太网。请在iPhone上打开“设置→Wi-Fi”，手动加入“{ssid}”，输入该Wi-Fi的密码。若已连接，请保持连接并等待CarPlay画面，无需反复点击启动接收。',{ssid:message.ssid});$('lan-guide').hidden=false}
  if(message.type==='starting'||message.type==='started'){lastReceiverStatus='';state(true)}
  if(message.type==='requested-fps'){$('fps-fallback').hidden=message.attempt>=message.requested;text('fps-fallback','当前已从{requested}fps回退至{attempt}fps',{requested:message.requested,attempt:message.attempt})}
  if(message.type==='status'||message.type==='diagnostic'){if(message.type==='status'){lastReceiverStatus=message.status+' '+(message.detail||'');text('status',message.status);text('status-detail',message.detail||'')}pushBounded(logs,diagnosticLine(message),LOG_LIMIT,LOG_CAP);renderScheduler.mark('logs')}
  if(message.type==='bench-event'){benchLastResult=message.message||'台架事件已记录';if(message.profile==='mbux-main-screen')pushBounded(benchEvents,{...message.event,message:message.message},BENCH_EVENT_LIMIT,BENCH_EVENT_CAP);renderScheduler.mark('bench')}
  if(message.type==='scenario-bench-event'){uiDiagnostics.scenarioEvents++;pushBounded(scenarioBenchEvents,message.event,SCENARIO_BENCH_LIMIT,SCENARIO_BENCH_CAP);renderScheduler.mark('scenario');if(BENCH_LIFECYCLE_EVENTS.has(message.event?.name))call('bench-status').then(reply=>{if(reply.ok){scenarioBenchScenario=reply.scenario;applyScenarioBenchStatus(reply.status);renderScheduler.mark('scenario',true)}})}
  if(message.type==='scenario-bench-error'){toast(message.error||'实时台架接收端启动失败');call('bench-status').then(reply=>{if(reply.ok){scenarioBenchScenario=reply.scenario;applyScenarioBenchStatus(reply.status);renderScheduler.mark('scenario',true)}})}
  if(message.type==='strict-conformance-event'){strictConformanceSummary=message.summary;strictConformanceReportPath='';renderScheduler.mark('strict')}
  if(message.type==='strict-report'){strictConformanceSummary=message.report;strictConformanceReportPath=message.path||'';renderScheduler.mark('strict',true);toast(message.report?.passed?'Strict Conformance 通过':'Strict Conformance 发现违规')}
  if(message.type==='connected'){$('lan-guide').hidden=true;lastReceiverStatus='正在接收CarPlay视频';text('status',lastReceiverStatus);text('status-detail','');text('side-status','已收到视频')}
  if(message.type==='stopped'){
    $('lan-guide').hidden=true;
    const failure=/失败|拒绝|未建立|超时|无法|没有检测|请选择|异常|已断开/.test(lastReceiverStatus);state(false);metadata({title:'',artist:'',album:'',playing:false,canSeek:false,durationMs:0,positionMs:0},true);
    if(navigator.mediaSession){navigator.mediaSession.metadata=null;navigator.mediaSession.playbackState='none';for(const action of ['play','pause','previoustrack','nexttrack','seekto']){try{navigator.mediaSession.setActionHandler(action,null)}catch{}}}
    if(!failure){text('status','接收已停止');text('status-detail','可以重新启动接收。')}mediaFormat=undefined;text('actual-media-format','等待iPhone协商');
  }
  if(message.type==='metrics'){$('show-video').disabled=!(running&&message.decodedWidth);$('metric-request').textContent=message.requested+'fps';$('metric-attempt').textContent=running?message.attempt+'fps':'—';$('metric-received').textContent=running?message.receivedFps.toFixed(1)+'fps':'—';$('metric-decoded').textContent=running?(message.decodedFps||0).toFixed(1)+'fps':'—';if(message.decodedWidth)text('video-size','实际解码尺寸：{width}×{height}',{width:message.decodedWidth,height:message.decodedHeight})}
  if(message.type==='audio-config'&&message.opts.media){mediaFormat=message.opts;renderMediaFormat()}
  if(message.type==='now-playing')metadata(message.state,message.artChanged);if(message.type==='position')position(message.positionMs);
});
(async()=>{
  const r=await call('state');if(!r.ok)return;config=r.settings;config.language=config.language||'system';locale=r.locale||navigator.language;resolutionChoice=config.resolutionMode;updateState=r.updates||{};platformInfo=r.platform||platformInfo;theme(r.dark);state(r.running);$('show-video').disabled=!(r.running&&r.stats?.decodedWidth);$('version').textContent=$('about-version').textContent=r.version;literal('architecture',r.architecture||'x64');
  await loadScenarioChoices();await loadVehicleProfiles();const scenarioState=await call('bench-status');if(scenarioState.ok){scenarioBenchScenario=scenarioState.scenario;scenarioBenchStatus=scenarioState.status||{};renderScenarioBench()}
  connectionFields();renderWired(r.wired);benchVideoObservation=r.settings.testBenchProfile==='chery-149'&&r.stats?.decodedWidth?{width:r.stats.decodedWidth,height:r.stats.decodedHeight}:null;benchLastResult=[...(r.diagnostics||[])].reverse().find(item=>String(item.status||'').startsWith('兼容性台架：'))?.status||'';renderBench();
  const changeConnectionType=async mode=>{
    if(mode===config.connectionType)return;
    const saved=await save('connectionType',mode);
    connectionFields();
    if(saved.ok)await refreshConnection();
  };
  $('wired-mode').onclick=()=>changeConnectionType('wired');
  $('wireless-mode').onclick=()=>changeConnectionType('wireless');
  $('autoStartUsb').checked=config.autoStartUsb;
  $('autoStartUsb').onchange=async()=>{
    await save('autoStartUsb',$('autoStartUsb').checked);
    $('autoStartUsb').checked=config.autoStartUsb;
  };
  $('refresh-wired').onclick=refreshConnection;
  for(const item of r.diagnostics||[])logs.push(diagnosticLine(item));renderLogs();text('auth-status',r.auth?'文件已就绪，等待iPhone验证':'缺少文件');
  bindNetworkEditing();
  for(const key of ['ssid','password','channel','fps','theme','closeBehavior','language']){$(key).value=config[fieldKey(key)];$(key).addEventListener('change',()=>save(fieldKey(key),['channel','fps'].includes(key)?Number($(key).value):$(key).value))}
  $('receiverBackend').addEventListener('change',async()=>{
    const value=$('receiverBackend').value;
    if(value===config.receiverBackend)return;
    const saved=await save('receiverBackend',value);
    if(!saved.ok){$('receiverBackend').value=config.receiverBackend||'auto';return}
    location.reload();
  });
  for(const key of ['targetBluetooth','targetUsb','inputDevice','outputDevice'])$(key).addEventListener('change',()=>save(fieldKey(key),$(key).value));
  $('networkInterface').addEventListener('change',async()=>{await save(fieldKey('networkInterface'),$('networkInterface').value);await networks()});
  $('network-auto').onclick=async()=>{invalidateNetworkRead('networkInterface');await save(fieldKey('networkInterface'),'');await networks()};
  $('network-action').onclick=()=>call($('network-action').dataset.operation);
  for(const key of ['mediaVolume','callVolume']){$(key).value=Math.round(config[key]*100);$(key==='mediaVolume'?'media-label':'call-label').textContent=$(key).value+'%';$(key).addEventListener('input',()=>{$(key==='mediaVolume'?'media-label':'call-label').textContent=$(key).value+'%';save(key,Number($(key).value)/100)})}
  $('lanAccessPointMac').addEventListener('change',()=>save('lanAccessPointMac',$('lanAccessPointMac').value.trim()));$('wirelessMode').addEventListener('change',async()=>{const mode=$('wirelessMode').value;++networkReadRequest;const saved=await save('wirelessMode',mode);if(!saved.ok){if($('wirelessMode').value===mode)$('wirelessMode').value=config.wirelessMode;return}if($('wirelessMode').value!==mode)return;result('network-result','');wirelessFields();await networks()});wirelessFields();
  $('strictPixels').onchange=()=>saveDisplay({strictPixels:$('strictPixels').checked});
  $('resolutionPreset').onchange=async()=>{const value=$('resolutionPreset').value;resolutionChoice=value;$('custom-size').hidden=value!=='custom';if(value==='native')await saveDisplay({fullScreen:true});else if(value==='custom')await saveDisplay({fullScreen:false,width:Number($('width').value),height:Number($('height').value)});else{const [width,height]=value.split('x').map(Number);await saveDisplay({fullScreen:false,width,height})}};
  $('width').oninput=$('height').oninput=()=>{$('request-pixels').textContent=($('width').value||'—')+'×'+($('height').value||'—')};
  $('width').onchange=$('height').onchange=()=>saveDisplay({width:Number($('width').value),height:Number($('height').value)});$('fullScreen').onchange=()=>saveDisplay({fullScreen:$('fullScreen').checked});$('displayId').onchange=()=>{const item=displayItems.find(d=>d.id===Number($('displayId').value));if(item){$('strictPixels').disabled=true;$('strictPixels').checked=false;for(const option of $('resolutionPreset').options)if(option.value==='native')option.disabled=true;saveDisplay({displayId:item.id})}};
  $('start').onclick=async()=>{const active=running;$('start').disabled=true;try{const saved=await Promise.all([...pendingSaves]);if(displayError){showPage('display');result('display-error',displayError);return}if(saved.some(value=>!value.ok&&value.code!=='display-save-superseded'))return;await call(active?'restart':'start')}finally{$('start').disabled=false}};$('stop').onclick=()=>call('stop');$('show-video').onclick=()=>call('show-video');
  $('audioEnabled').checked=config.audioEnabled!==false;$('audioEnabled').onchange=()=>save('audioEnabled',$('audioEnabled').checked);$('open-auth').onclick=()=>call('open-auth');$('open-log').onclick=()=>call('open-log');bindPeripherals();
  $('bench-profile').onchange=configureBench;$('bench-crash-iaplink').onchange=configureBench;$('bench-crash-tunnel').onchange=configureBench;$('bench-mbux-strict').onchange=configureBench;
  $('strict-conformance').onchange=async()=>{const saved=await save('strictConformance',$('strict-conformance').checked);if(!saved.ok)text('bench-control-feedback',saved.error||'Strict Mode 设置未保存')};
  $('bench-borrow-screen').onclick=()=>runBenchControl({action:'borrow-screen',durationMs:3000});
  $('bench-apply-view-area').onclick=()=>runBenchControl({action:'viewArea',index:Number($('bench-view-area').value)});
  $('bench-audio-nav').onclick=()=>runBenchControl({action:'audio-focus',owner:'phone',stream:'navigation'});
  $('bench-audio-call').onclick=()=>runBenchControl({action:'audio-focus',owner:'phone',stream:'phone'});
  $('bench-audio-radio').onclick=()=>runBenchControl({action:'audio-focus',owner:'receiver',stream:'radio'});
  $('bench-audio-return').onclick=()=>runBenchControl({action:'audio-focus',owner:'phone',stream:'media'});
  $('bench-apply-network').onclick=()=>runBenchControl({action:'network-condition',ipv6LinkLocalOnly:$('bench-ipv6-only').checked,mdnsDelayMs:Number($('bench-mdns-delay').value)});
  $('bench-drop-packets').onclick=()=>runBenchControl({action:'fault',fault:{type:'drop',transport:'rtsp-control',direction:'in',count:4}});
  $('bench-jitter').onclick=()=>runBenchControl({action:'fault',fault:{type:'jitter',transport:'video-tcp',direction:'in',minMs:20,maxMs:180,count:120}});
  $('bench-rst').onclick=()=>runBenchControl({action:'fault',fault:{type:'close',transport:'rtsp-control',mode:'rst'}});
  $('bench-mbux-take').onclick=()=>winplay.input({command:'mbux-take-main-screen'});$('bench-mbux-request').onclick=()=>winplay.input({command:'mbux-request-ui',strict:$('bench-mbux-strict').checked});
  $('bench-reset-mfi').onclick=async()=>{const reply=await call('reset-test-bench');if(reply.ok){config={...config,...reply.settings};benchLastResult='';renderBench()}};
  $('scenario-bench-load').onclick=()=>loadScenario('bench-load-builtin',{id:$('scenario-bench-select').value});
  $('scenario-bench-file').onclick=()=>loadScenario('bench-load-file');
  $('scenario-bench-replay').onclick=async()=>{scenarioBenchEvents=[];scenarioBenchLive=false;scenarioBenchControlApi=null;const reply=await call('bench-start-replay');if(reply.ok)renderScenarioBench(reply.status)};
  $('scenario-bench-live').onclick=async()=>{scenarioBenchEvents=[];const reply=await call('bench-start-live');if(reply.ok){scenarioBenchLive=true;scenarioBenchControlApi=reply.controlApi||null;renderScenarioBench({...reply.status,live:true})}};
  $('scenario-bench-network-cancelled').onclick=async()=>{const reply=await call('bench-mark-network-cancelled');if(reply.ok)renderScenarioBench(reply.status)};
  $('scenario-bench-complete').onclick=async()=>{const reply=await call('bench-complete');if(reply.ok){scenarioBenchLive=false;scenarioBenchControlApi=null;renderScenarioBench({...reply.status,live:false});toast(reply.evidence.passed?'L2 场景通过':'L2 场景未通过')}};
  $('scenario-bench-stop').onclick=async()=>{const reply=await call('bench-stop');if(reply.ok){scenarioBenchLive=false;scenarioBenchControlApi=null;renderScenarioBench({...reply.status,live:false})}};
  $('scenario-bench-evidence').onclick=()=>call('bench-open-evidence');
  $('autoReconnect').checked=config.autoReconnect===true;$('autoReconnect').onchange=()=>save('autoReconnect',$('autoReconnect').checked);
  $('refresh-status').onclick=async()=>{const value=await call('state');if(value.ok){text('auth-status',value.auth?'文件已就绪，等待iPhone验证':'缺少文件');logs.length=0;for(const item of value.diagnostics||[])logs.push(diagnosticLine(item));renderLogs();updateState=value.updates||updateState;renderUpdates()}};
  $('hotspot-settings').onclick=()=>call(config.wirelessMode==='lan'?'settings-location':'settings-hotspot');$('bluetooth-settings').onclick=()=>call('settings-bluetooth');$('open-macplay').onclick=()=>call('open-macplay');$('refresh-bt').onclick=bluetooth;$('refresh-network').onclick=networks;$('refresh-displays').onclick=displays;$('refresh-audio').onclick=()=>audioDevices(true);
  $('import-auth').onclick=async()=>{const value=await winplay.call('import-auth');if(value.ok){text('auth-status','认证文件已更新');result('auth-result',platformInfo.receiverBackend==='macplay'?'认证材料已保存到MacPlay接收目录':'认证材料已用Windows DPAPI保护保存')}else result('auth-result',value.error)};
  $('export-diagnostics').onclick=async()=>{const value=await winplay.call('export-diagnostics');result('log-result',value.ok?'日志已导出':value.error)};
  $('project-home').onclick=()=>call('open-project');$('release-notes').onclick=()=>call('open-release');$('download-update').onclick=()=>call('download-update');
  $('check-updates').onclick=async()=>{$('check-updates').disabled=true;text('check-updates','正在检查更新…');try{const value=await winplay.call('check-updates');if(value.updates)updateState=value.updates;else if(!value.ok)updateState={...updateState,checking:false,status:'检查更新失败',detail:value.error}}finally{renderUpdates()}};
  $('automatic-updates').onchange=async()=>{const button=$('automatic-updates');button.disabled=true;try{const value=await call('set-automatic-updates',{enabled:button.checked});if(value.updates)updateState=value.updates;else if(value.ok)updateState.automatic=button.checked;renderUpdates()}finally{button.disabled=false}};
  $('previous').onclick=()=>winplay.input({command:'media',index:5});$('playpause').onclick=()=>winplay.input({command:'media',index:3});$('next').onclick=()=>winplay.input({command:'media',index:4});$('seek').addEventListener('change',()=>winplay.input({command:'seek',ms:Math.round(Number($('seek').value))}));
  $('read-network').onclick=async()=>{
    if(networkReadBusy)return;const button=$('read-network'),mode=$('wirelessMode').value||config.wirelessMode,request=++networkReadRequest,before=[...pendingSaves],edits=new Map(networkEdits);
    const current=()=>request===networkReadRequest&&mode===config.wirelessMode&&mode===($('wirelessMode').value||config.wirelessMode);
    networkReadBusy=true;button.disabled=true;text('read-network','正在读取网络和密码…');result('network-result','');
    const operation=(async()=>{
      const previous=await Promise.all(before);if(!current())return {ok:true,ignored:true};if(previous.some(value=>!value.ok))return {ok:false};
      const value=await winplay.call('read-current-network',{mode});if(!current())return {ok:true,ignored:true};
      if(!value.ok){result('network-result',value.error||'未能读取当前网络，请检查网络设置后重试。');return value}
      if(value.mode&&value.mode!==mode)return {ok:true,ignored:true};
      if(typeof value.ssid!=='string'||!value.ssid){result('network-result','未能读取当前网络，请检查网络设置后重试。');return {ok:false}}
      const lan=mode==='lan',keys=lan?{ssid:'lanSsid',password:'lanPassword',channel:'lanChannel'}:{ssid:'ssid',password:'password',channel:'channel'},values={[keys.ssid]:value.ssid};
      if(lan)values.lanAccessPointMac=value.bssid||'';
      if(Number.isInteger(value.channel)&&value.channel>=(lan?1:0)&&value.channel<=196)values[keys.channel]=value.channel;
      const passwordRead=value.passwordRead!==false&&typeof value.password==='string'&&value.password.length>0,networkChanged=value.ssid!==config[keys.ssid];if(passwordRead)values[keys.password]=value.password;else if(networkChanged)values[keys.password]='';
      const saved=await call('save',values);if(!saved.ok){if(current())result('network-result',saved.error||'网络设置保存失败，请重试。');return saved}
      for(const [key,value] of Object.entries(values))if((networkEdits.get(key)||0)===(edits.get(key)||0))config[key]=value;
      if(!current())return {ok:true,ignored:true};
      wirelessFields();await networks();if(current())result('network-result',passwordRead?'已读取当前网络和密码。':networkChanged?'已读取新网络，未能读取密码；请手动填写。':'已读取当前网络，未能读取密码；已保留原密码。',value.warning||'');
      return saved;
    })().catch(error=>{if(current())result('network-result',error.message||'未能读取当前网络，请检查网络设置后重试。');return {ok:false}});pendingSaves.add(operation);
    try{return await operation}finally{pendingSaves.delete(operation);networkReadBusy=false;text('read-network','读取当前网络和密码');button.disabled=false}
  };
  $('collapse-sidebar').onclick=()=>document.body.classList.toggle('sidebar-collapsed');const resizer=$('sidebar-resizer');resizer.onpointerdown=e=>{resizer.setPointerCapture(e.pointerId);resizer.onpointermove=event=>{document.querySelector('aside').style.width=Math.max(150,Math.min(200,event.clientX))+'px'};resizer.onpointerup=()=>{resizer.onpointermove=null}};
  document.addEventListener('keydown',event=>{if(event.key!=='Enter'||event.defaultPrevented||event.ctrlKey||event.altKey||event.metaKey||$('receiver-footer').hidden||$('start').disabled)return;if(event.target.closest('button,select,summary')||event.target.matches('input[type=range],input[type=checkbox]'))return;event.preventDefault();event.target.blur?.();$('start').click()});
  let refreshing=false;window.addEventListener('focus',async()=>{if(refreshing)return;refreshing=true;try{await Promise.all([refreshConnection(),displays(),audioDevices()])}finally{refreshing=false}});applyPlatformSupport(r.platform);applyLanguage();await Promise.all([refreshConnection(),displays(),audioDevices()]);navigator.mediaDevices.addEventListener('devicechange',()=>audioDevices());
})().catch(()=>toast('界面初始化失败，请重新打开WinPlay'));
