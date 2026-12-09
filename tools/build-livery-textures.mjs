import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const { unzipPrefix } = await import('file:///D:/FlightWeb/flight-web/tools/zip-prefix.mjs');
const ZIP='D:/FlightWeb/FSLTL-Liveries/Liveries-1.7.0.zip';
const TEXDIR='D:/FlightWeb/flight-web/public/models/fsltl/tex';
const TMP='D:/System/文档/Doubao/fsltl/work/tex_tmp';
const TEXCONV='D:/App/DirectXTex/texconv.exe';
const LIMIT = Number(process.argv[2] || 0);
const SIZE = Number(process.argv[3] || 1024);
const SHARD = process.argv[4] || '';
fs.mkdirSync(TEXDIR,{recursive:true});
fs.mkdirSync(TMP,{recursive:true});

const entries = unzipPrefix(ZIP,'','',{list:true}).map(x=>x.name);
const sets = new Map();
for (const n of entries) {
  const m = n.match(/^FSLTL_([A-Za-z0-9]+)_([A-Za-z0-9_]+)\/(texture\.[^/]+)\/([^/]+\.dds)$/i);
  if (!m) continue;
  const [, type, code, texDir, dds] = m;
  if (!/_T\./i.test(dds)) continue;
  const key = `${type}_${code}`;
  const cur = sets.get(key);
  const cand = { type, code, texDir, dds, size:0 };
  if (!cur) sets.set(key, cand);
}
console.log('sets found:', sets.size);
let list = [...sets.values()];
if (LIMIT) list = list.slice(0, LIMIT);
if (SHARD) { const [k,n] = SHARD.split('/').map(Number); list = list.filter((_,i)=>i%n===k); console.log('shard', SHARD, 'of', n, '->', list.length); }
let ok=0, skip=0, fail=0; const t0=Date.now();
for (let i=0;i<list.length;i++){
  const s = list[i];
  const out = path.join(TEXDIR, `${s.type.toLowerCase()}_${s.code}.png`);
  if (fs.existsSync(out)) { skip++; continue; }
  const work = path.join(TMP, `${s.type}_${s.code}`);
  try {
    fs.rmSync(work,{recursive:true,force:true});
    fs.mkdirSync(work,{recursive:true});
    unzipPrefix(ZIP, `FSLTL_${s.type}_${s.code}/${s.texDir}/`, work, {});
    const found = [];
    const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p2=path.join(d,e.name);e.isDirectory()?walk(p2):found.push(p2);}};
    walk(work);
    const ddsPath = found.find(f=>/_T\.(PNG|DDS)?.*\.dds$/i.test(path.basename(f))) || found.find(f=>/\.dds$/i.test(f));
    if (!ddsPath) { fail++; if(fail<8) console.log('NO_DDS', s.type, s.code, found.length); continue; }
    execFileSync(TEXCONV, ['-nologo','-ft','png','-w',String(SIZE),'-h',String(SIZE),'-o',work,ddsPath],{stdio:'ignore'});
    const pngs = fs.readdirSync(work).filter(f=>f.toLowerCase().endsWith('.png'));
    if (!pngs.length) { fail++; continue; }
    fs.copyFileSync(path.join(work,pngs[0]), out);
    ok++;
  } catch(e) { fail++; if(fail<6) console.log('FAIL',s.type,s.code,String(e).slice(0,110)); }
  finally { fs.rmSync(work,{recursive:true,force:true}); }
  if ((i+1)%50===0) {
    const el=(Date.now()-t0)/1000;
    console.log(`[${i+1}/${list.length}] ok=${ok} skip=${skip} fail=${fail} ${(el/(i+1)).toFixed(2)}s/套 预计剩余 ${Math.round(el/(i+1)*(list.length-i-1)/60)}min`);
  }
}
console.log(`DONE ok=${ok} skip=${skip} fail=${fail} total=${list.length} 用时 ${Math.round((Date.now()-t0)/60000)}min`);