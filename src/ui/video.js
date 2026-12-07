const fitGap=()=>viewport?.strictPixels===false?4/(window.devicePixelRatio||1):0;
function updateFit(){
 const box=canvas.getBoundingClientRect();
 canvas.style.objectFit=winplayGeometry.coversRoundingGap(box.width,box.height,canvas.width,canvas.height,fitGap())?'cover':'contain';
}
let viewport;function pixelViewport(){if(!viewport)return;if(viewport.strictPixels===false){document.body.style.width='100%';document.body.style.height='100%';canvas.style.width='100%';canvas.style.height='100%';updateFit();return}const scale=window.devicePixelRatio||1;document.body.style.width=viewport.width/scale+'px';document.body.style.height=viewport.height/scale+'px';canvas.style.width=viewport.width/scale+'px';canvas.style.height=viewport.height/scale+'px';updateFit()}
const canvas=document.getElementById('screen'),ctx=canvas.getContext('2d',{alpha:false});let count=0,lastStats=performance.now(),visible=false,decodedWidth=0,decodedHeight=0,recoveryImageCheckPending=false;
const recoverySampleCanvas=document.createElement('canvas');recoverySampleCanvas.width=16;recoverySampleCanvas.height=16;const recoverySampleContext=recoverySampleCanvas.getContext('2d',{alpha:false,willReadFrequently:true});
function inspectRecoveryImage(){
 const insetX=Math.max(0,Math.floor(canvas.width*.08)),insetY=Math.max(0,Math.floor(canvas.height*.08)),sampledPixels=256;
 try{
  recoverySampleContext.drawImage(canvas,insetX,insetY,Math.max(1,canvas.width-2*insetX),Math.max(1,canvas.height-2*insetY),0,0,16,16);
  const pixels=recoverySampleContext.getImageData(0,0,16,16).data;let nonBlackPixels=0;
  for(let index=0;index<pixels.length;index+=4)if(pixels[index]+pixels[index+1]+pixels[index+2]>=48)nonBlackPixels++;
  return {sampledPixels,nonBlackPixels,nonBlack:sampledPixels>0&&nonBlackPixels>=Math.max(1,Math.ceil(sampledPixels*.02)),source:'canvas'};
 }catch(error){return {sampledPixels:0,nonBlackPixels:0,nonBlack:false,source:'canvas-error:'+String(error?.message||error).slice(0,100)}}
}
const painter=new WinPlayLatestVideoPainter({schedule:callback=>requestAnimationFrame(callback),cancel:id=>cancelAnimationFrame(id),fail:reason=>winplay.input({command:'decode-error',reason}),draw(frame){const size=WinPlayVideoLayout.renderSize(frame.displayWidth,frame.displayHeight,viewport);if(canvas.width!==size.width||canvas.height!==size.height){canvas.width=size.width;canvas.height=size.height;updateFit();winplay.input({command:'video-size',width:size.width,height:size.height})}ctx.drawImage(frame,0,0,size.width,size.height);if(recoveryImageCheckPending){recoveryImageCheckPending=false;winplay.input({command:'screen-recovery-image',...inspectRecoveryImage()})}if(!visible){visible=true;winplay.input({command:'video-visible'})}}});
const receiver=new WinPlayVideoReceiver({Decoder:VideoDecoder,Chunk:EncodedVideoChunk,ack:(frame,state)=>winplay.input({command:'video-ack',frameId:frame.frameId,generation:frame.generation,...state}),reset:()=>painter.clear(),requestKey:()=>winplay.input({command:'request-keyframe'}),fail:reason=>winplay.input({command:'decode-error',reason}),recover:reason=>winplay.input({command:'video-recovery',reason}),output(frame){decodedWidth=frame.displayWidth;decodedHeight=frame.displayHeight;count++;painter.submit(frame)}});
window.addEventListener('unload',()=>{painter.close();receiver.close()});
window.addEventListener('resize',pixelViewport);
winplay.on(m=>{if(m.type==='video-viewport'){viewport=m;pixelViewport()}if(m.type==='video-config')receiver.configure(m);if(m.type==='video-frame')receiver.decode(m);if(m.type==='screen-recovery-check')recoveryImageCheckPending=true});
let dragging=false,last={x:.5,y:.5},wheelActive=false,wheelTimer,wheelFrame,wheelX=0,wheelY=0;
const touch=(p,down)=>winplay.input({command:'touch',x:p.x,y:p.y,down});
function point(e,clamp=false){return winplayGeometry.coordinates(e.clientX,e.clientY,canvas.getBoundingClientRect(),canvas.width,canvas.height,clamp,fitGap())}
canvas.addEventListener('pointerdown',e=>{if(e.button!==0)return;const p=point(e);if(!p)return;endWheel();dragging=true;last=p;canvas.setPointerCapture(e.pointerId);touch(p,true)});
canvas.addEventListener('pointermove',e=>{const p=point(e,dragging);if(p)last=p;if(dragging&&p)touch(p,true)});
function release(){if(dragging){dragging=false;touch(last,false)}}
canvas.addEventListener('pointerup',release);canvas.addEventListener('pointercancel',release);canvas.addEventListener('lostpointercapture',release);window.addEventListener('blur',()=>{release();endWheel()});
function endWheel(){clearTimeout(wheelTimer);cancelAnimationFrame(wheelFrame);wheelFrame=0;wheelX=wheelY=0;if(wheelActive){wheelActive=false;touch(last,false)}}
canvas.addEventListener('wheel',e=>{e.preventDefault();if(dragging)return;const p=point(e);if(!p)return;if(!wheelActive){last=p;wheelActive=true;touch(last,true)}const box=canvas.getBoundingClientRect(),area=winplayGeometry.contentRect(box.width,box.height,canvas.width,canvas.height,fitGap()),delta=winplayGeometry.wheelDelta(e.deltaX,e.deltaY,e.deltaMode,area.width,area.height,window.devicePixelRatio||1);wheelX+=delta.x;wheelY+=delta.y;if(!wheelFrame)wheelFrame=requestAnimationFrame(()=>{wheelFrame=0;last={x:Math.max(.02,Math.min(.98,last.x-Math.max(-.04,Math.min(.04,wheelX)))),y:Math.max(.02,Math.min(.98,last.y-Math.max(-.04,Math.min(.04,wheelY))))};wheelX=wheelY=0;touch(last,true)});clearTimeout(wheelTimer);wheelTimer=setTimeout(endWheel,180)},{passive:false});
window.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();winplay.input({command:'video-minimize'})}});setInterval(()=>{const now=performance.now();if(now-lastStats>=1000){winplay.input({command:'decoded',fps:count*1000/(now-lastStats),width:decodedWidth,height:decodedHeight});count=0;lastStats=now}},1000);

