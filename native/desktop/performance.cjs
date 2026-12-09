// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
const {_electron: electron}=require('playwright');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
(async()=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'native-paint-'));let app;
 try {
  await fs.copyFile(path.join(__dirname,'../tests/desktop-paint.py'),path.join(folder,'paint.py'));
  if(process.env.PAINT_TEXTURE==='1'){
   const pixels=Buffer.alloc(900*550*4);
   for(let y=0;y<550;y++)for(let x=0;x<900;x++){const p=(y*900+x)*4;
    const flat=x>=610&&x<710&&y>=200&&y<310;
    pixels[p]=flat?68:(x*13+y*17)%256;pixels[p+1]=flat?51:(x*7^y*11)%256;pixels[p+2]=flat?34:(x*3+y*19)%256;
   }
   await fs.writeFile(path.join(folder,'texture.bin'),pixels);
  }
  app=await electron.launch({...(process.env.NATIVE_DESKTOP_EXE?{executablePath:process.env.NATIVE_DESKTOP_EXE,args:[`--user-data-dir=${folder}/profile`]}:{args:[__dirname,`--user-data-dir=${folder}/profile`]}),env:{...process.env}});
  await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},folder);
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  await page.evaluate(()=>{
   window.paintMode='tight';window.paintSockets=[];window.paintBytes=0;
   const send=WebSocket.prototype.send;
   WebSocket.prototype.send=function(data){
    if(!window.paintSockets.includes(this)){window.paintSockets.push(this);this.addEventListener('message',e=>{window.paintBytes+=e.data.byteLength??e.data.size??0;});}
    const b=data instanceof ArrayBuffer?new Uint8Array(data):ArrayBuffer.isView(data)?new Uint8Array(data.buffer,data.byteOffset,data.byteLength):null;
    if(b?.length>=4&&b[0]===2){
     const v=new DataView(b.buffer,b.byteOffset,b.byteLength),count=v.getUint16(2);
     if(b.length===4+count*4){
      const offered=Array.from({length:count},(_,i)=>v.getInt32(4+i*4));
      window.paintEncodings=offered;
      if(window.paintMode!=='default'){
       const caps=offered.filter(n=>![0,1,2,5,6,7,16,-260,21,50].includes(n)&&!(n>=-32&&n<=-23)&&!(n>=-256&&n<=-247));
       const enc=window.paintMode==='tight'?[1,7,-260,16,21,5,2,6,0,...caps,-26,-254]:window.paintMode==='local'?[1,7,0,...caps,-256]:[1,0,...caps];
       const out=new Uint8Array(4+enc.length*4),d=new DataView(out.buffer);out[0]=2;d.setUint16(2,enc.length);enc.forEach((n,i)=>d.setInt32(4+i*4,n));data=out;
      }
     }
    }
    return send.call(this,data);
   };
  });
  await page.evaluate(mode=>window.paintMode=mode,(process.env.PAINT_MODES??'default,default,default').split(',')[0]);
  await page.waitForFunction(()=>!document.querySelector('#boot').disabled);
  await page.locator('#memory').fill('4096');await page.locator('#cpus').fill(process.env.NATIVE_CPUS??'1');
  if(process.env.NATIVE_JIT==='1')await page.locator('#jit').check();
  await page.locator('#auto-desktop').check();await page.locator('#boot').click();
  await page.waitForFunction(()=>document.querySelector('#status').textContent==='Running',{}, {timeout:180000});
  await page.locator('#readonly').uncheck();await page.locator('#mount').click();
  await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('/mnt/folder1'));
  // Let session autostart finish before interleaved samples.
  await new Promise(r=>setTimeout(r,Number(process.env.PAINT_SETTLE_MS??15000)));
  console.log('PAINT_CONFIG',JSON.stringify({date:new Date().toISOString(),host:os.cpus()[0]?.model,settleMs:Number(process.env.PAINT_SETTLE_MS??15000),cpus:process.env.NATIVE_CPUS??'1',jit:process.env.NATIVE_JIT??'0',textured:process.env.PAINT_TEXTURE==='1',executable:process.env.NATIVE_DESKTOP_EXE??'development'}));
  const results=[];
  for(const [index,mode] of (process.env.PAINT_MODES??'default,default,default').split(',').entries()){
   if(index){await page.evaluate(mode=>{window.paintMode=mode;window.paintSockets.at(-1).close();},mode);await page.waitForFunction(()=>document.querySelector('#status').textContent==='Desktop disconnected');await page.locator('#desktop-tab').click();await page.waitForFunction(()=>document.querySelector('#status').textContent==='Running');}
   else await page.evaluate(mode=>window.paintMode=mode,mode);
   // Keep the server cursor outside the measured surface as well as the host cursor.
   const canvasBox=await page.locator('#desktop canvas').boundingBox();
   await page.mouse.move(canvasBox.x+canvasBox.width-8,canvasBox.y+canvasBox.height-8);await page.mouse.move(5,5);
   if(mode==='default'){const offered=await page.evaluate(()=>window.paintEncodings);assert.ok(offered.includes(7)&&offered.includes(-256));assert.ok(!offered.some(n=>(n>=-32&&n<=-23)||[21,50,-260,16].includes(n)));}
   const stop=`stop-${index}`,resultName=`result-${index}.json`,errorName=`error-${index}.txt`; 
   await page.evaluate(({textured,stop,resultName,errorName})=>{
    window.paintMismatches=()=>{
     const c=document.querySelector('#desktop canvas'),pixels=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let bad=0;window.paintDiffs=[];
     for(let y=100;y<390;y+=13)for(let x=100;x<750;x+=17){
      const child=x>=100&&x<340&&y>=100&&y<280,flat=!textured||(x>=610&&x<710&&y>=200&&y<310);
      const expected=child?[221,68,34]:flat?[34,51,68]:[(x*3+y*19)%256,(x*7^y*11)%256,(x*13+y*17)%256];
      const i=((y+10)*c.width+x+10)*4;if(expected.some((v,ch)=>pixels[i+ch]!==v)){bad++;if(window.paintDiffs.length<12)window.paintDiffs.push({x,y,expected,actual:[...pixels.slice(i,i+3)]});}
     }
     return bad;
    };
    window.paintSamples=[];window.paintStarted=false;window.paintBytes=0;window.paintRecording=true;
    function tick(){if(!window.paintRecording)return;const c=document.querySelector('#desktop canvas');const p=c.getContext('2d').getImageData(25,25,1,1).data;
     if(Math.abs(p[1]-180)<5&&Math.abs(p[2]-90)<5){const id=p[0]-10;if(id===0)window.paintStarted=true;if(window.paintStarted&&id>=0&&id<=60&&!window.paintSamples.some(v=>v.id===id))window.paintSamples.push({id,t:performance.now()});}requestAnimationFrame(tick);}
    requestAnimationFrame(tick);
    window.nativeLinux.write('DISPLAY=:1 XAUTHORITY=/run/kw-desktop/Xauthority python3 /mnt/folder1/paint.py /mnt/folder1/'+stop+(textured?' /mnt/folder1/texture.bin':'')+' > /mnt/folder1/'+resultName+' 2>/mnt/folder1/'+errorName+'\r');
   },{textured:process.env.PAINT_TEXTURE==='1',stop,resultName,errorName});
   await page.waitForFunction(()=>window.paintStarted,{}, {timeout:90000});
   await fs.writeFile(path.join(folder,stop+'.start'),'');
   const end=Date.now()+90000;let guest;
   while(Date.now()<end){try{guest=JSON.parse(await fs.readFile(path.join(folder,resultName),'utf8'));break;}catch{await new Promise(r=>setTimeout(r,100));}}
   assert.ok(guest,await fs.readFile(path.join(folder,errorName),'utf8'));
   await page.waitForFunction(()=>window.paintSamples.some(v=>v.id===60),{}, {timeout:60000});
   if(mode!=='tight')await page.waitForFunction(()=>window.paintMismatches()===0,{}, {timeout:15000});
   else await page.waitForFunction(()=>{const p=document.querySelector('#desktop canvas').getContext('2d').getImageData(650,250,1,1).data;return [34,51,68].every((v,i)=>Math.abs(p[i]-v)<=2);}, {}, {timeout:15000}).catch(()=>{});
   const observed=await page.evaluate(()=>{window.paintRecording=false;const c=document.querySelector('#desktop canvas'),ctx=c.getContext('2d');return {samples:window.paintSamples,bytes:window.paintBytes,mismatches:window.paintMismatches(),background:[...ctx.getImageData(650,250,1,1).data],window:[...ctx.getImageData(150,150,1,1).data]};});
   if(mode!=='tight')assert.ok(observed.background.every((v,i)=>Math.abs(v-[34,51,68,255][i])<=2),'Movement left stale pixels: '+observed.background);if(mode!=='tight')assert.deepEqual(observed.window,[221,68,34,255]);
   const active=observed.samples.filter(v=>v.id>0);const result={mode,warmup:index===0,...guest,updates:active.length,deliveryMs:Math.round(active.at(-1).t-active[0].t),bytes:observed.bytes,mismatches:observed.mismatches,background:observed.background};results.push(result);console.log('PAINT',JSON.stringify(result));
   await fs.writeFile(path.join(folder,stop),'');
   const stopped=Date.now()+30000;for(;;){if(await fs.stat(path.join(folder,stop+'.done')).catch(()=>null))break;if(Date.now()>stopped)throw new Error('Paint helper did not stop');await new Promise(r=>setTimeout(r,100));}
  }
  console.log('PAINT_RESULTS',JSON.stringify(results));await page.locator('#shutdown').click();await page.waitForFunction(()=>document.querySelector('#status').textContent==='Shut down · disk flushed',{}, {timeout:120000});
 }catch(e){console.error('FIXTURE',folder);if(app){const p=await app.firstWindow();await p.screenshot({path:path.join(process.env.NATIVE_SCREENSHOTS??os.tmpdir(),'native-paint-failure.png')});console.error(await p.evaluate(()=>({log:document.querySelector('#log').textContent.slice(-2000),mode:window.paintMode,encodings:window.paintEncodings,samples:window.paintSamples?.slice(-3),diffs:window.paintDiffs})));}throw e;
 }finally{if(app)await app.close();await fs.rm(folder,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
