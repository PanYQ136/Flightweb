import { createRequire } from 'node:module';
import { resolveChromeExecutable } from '../scripts/chrome-exec.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
const require = createRequire(new URL('file:///D:/FlightWeb/flight-web/package.json'));
const puppeteer = require('puppeteer-core');
const { executablePath } = resolveChromeExecutable();
const models = ['b789','c172','citation2','mq9'];
const out = 'D:/FlightWeb/work/render-check-20261202';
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
    writeFileSync(`${out}/${m}.png`, Buffer.from(data.split(',')[1],'base64'));
    console.log('ok',m);
  }catch(e){ failures.push([m,String(e)]); console.log('FAIL',m,String(e)); }
}
await b.close();
writeFileSync(`${out}/failures.json`,JSON.stringify(failures,null,1));
console.log('done',models.length-failures.length,'/',models.length);
