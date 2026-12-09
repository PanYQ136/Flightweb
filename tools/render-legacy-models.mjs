import { createRequire } from 'node:module';
import { resolveChromeExecutable } from '../scripts/chrome-exec.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
const require = createRequire(new URL('file:///D:/FlightWeb/flight-web/package.json'));
const puppeteer = require('puppeteer-core');
const { executablePath } = resolveChromeExecutable();
const models = ['a320','a350','a380','ask21','b737','f15','fr24/a332','fr24/a343','fr24/a359','fr24/an225','fr24/b736','fr24/b748','fr24/b752','fr24/b753','fr24/b762','fr24/b763','fr24/b764','fr24/b772','fr24/b789','fr24/beluga','fr24/crj9','fr24/cs100','fr24/cs300','fr24/e190','fr24/ec135','fr24/pa28'];
const out = 'D:/FlightWeb/档案/Doubao/实时航班-旧模型原分辨率-20261202/render';
mkdirSync(out,{recursive:true});
const b = await puppeteer.launch({executablePath,headless:true,args:['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--disable-dev-shm-usage','--window-size=900,700']});
const p = await b.newPage();
await p.setViewport({width:900,height:700});
await p.goto('http://127.0.0.1:8080/tools/photo-render.html',{waitUntil:'networkidle2',timeout:60000});
await p.waitForFunction('window.__ready===true',{timeout:60000});
const failures=[];
for (const m of models){
  try{
    const data = await p.evaluate((u)=>window.__shot(u), `/models/${m}.glb`);
    writeFileSync(`${out}/${m.replace('/','_')}.png`, Buffer.from(data.split(',')[1],'base64'));
    console.log('ok',m);
  }catch(e){ failures.push([m,String(e)]); console.log('FAIL',m,String(e)); }
}
await b.close();
writeFileSync(`${out}/failures.json`,JSON.stringify(failures,null,1));
console.log('done',models.length-failures.length,'/',models.length);



