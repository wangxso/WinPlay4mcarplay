'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {renderSize}=require('../src/ui/video-layout.js');
const {coordinates}=require('../src/ui/geometry.js');

test('Chery test canvas stretches the full decoded frame to 1920x720',()=>{
 const rendered=renderSize(1280,720,{stretchVideo:true,renderWidth:1920,renderHeight:720});
 assert.deepEqual(rendered,{width:1920,height:720,stretched:true});
 assert.deepEqual(renderSize(1280,720,{}),{width:1280,height:720,stretched:false});
});

test('left, center, and right clicks span the whole 1920x720 canvas',()=>{
 const box={left:0,top:0,width:1920,height:720},point=x=>coordinates(x,360,box,1920,720);
 assert.deepEqual(point(0),{x:0,y:0.5});
 assert.deepEqual(point(960),{x:0.5,y:0.5});
 assert.deepEqual(point(1920),{x:1,y:0.5});
});
