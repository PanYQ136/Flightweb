import fs from 'node:fs';
import path from 'node:path';
const ROOT='D:/FlightWeb/flight-web';
const BASE=`${ROOT}/public/models/fsltl`;
const dirs=fs.readdirSync(BASE,{withFileTypes:true}).filter(d=>d.isDirectory()&&d.name!=='_probe'&&d.name!=='tex').map(d=>d.name);
let ok=0, skip=0, fail=0; let saved=0;
for(const dir of dirs){
  for(const variant of ['wide','line']){
    const file=`${BASE}/${dir}/${dir}-${variant}.glb`;
    if(!fs.existsSync(file)){skip++;continue;}
    try{
      const b=fs.readFileSync(file);
      const jl=b.readUInt32LE(12);
      const g=JSON.parse(b.subarray(20,20+jl).toString('utf8'));
      let off=20+jl,bin=null;
      while(off<b.length){const len=b.readUInt32LE(off),t=b.readUInt32LE(off+4);if(t===0x004e4942)bin=b.subarray(off+8,off+8+len);off+=8+len;}
      if(!bin){fail++;continue;}
      const H=Buffer.from(bin);
      const seen=new Set();
      let flipped=0;
      for(const m of g.meshes||[]) for(const pr of m.primitives||[]){
        const ai=pr.attributes.TEXCOORD_0;
        if(ai==null||seen.has(ai)) continue; seen.add(ai);
        const a=g.accessors[ai], bv=g.bufferViews[a.bufferView];
        if(a.componentType!==5126) continue;
        const st=bv.byteStride||8, base=(bv.byteOffset||0)+(a.byteOffset||0);
        for(let i=0;i<a.count;i++){const o=base+i*st;H.writeFloatLE(1-H.readFloatLE(o+4),o+4);flipped++;}
      }
      let stripped=0;
      for(const m of g.meshes||[]) for(const pr of m.primitives||[]) if(pr.attributes.COLOR_0!=null){delete pr.attributes.COLOR_0;stripped++;}
      for(const m of g.materials||[]){
        m.pbrMetallicRoughness=m.pbrMetallicRoughness||{};
        if(m.pbrMetallicRoughness.baseColorFactor) m.pbrMetallicRoughness.baseColorFactor=[1,1,1,1];
        m.alphaMode='OPAQUE'; m.doubleSided=true;
      }
      delete g.images; delete g.textures; delete g.samplers;
      let js=JSON.stringify(g); while(js.length%4!==0)js+=' ';
      const jb=Buffer.from(js,'utf8');
      const total=12+8+jb.length+8+H.length;
      const head=Buffer.alloc(12);head.writeUInt32LE(0x46546c67,0);head.writeUInt32LE(2,4);head.writeUInt32LE(total,8);
      const c0=Buffer.alloc(8);c0.writeUInt32LE(jb.length,0);c0.writeUInt32LE(0x4e4f534a,4);
      const c1=Buffer.alloc(8);c1.writeUInt32LE(H.length,0);c1.writeUInt32LE(0x004e4942,4);
      fs.writeFileSync(file,Buffer.concat([head,c0,jb,c1,H]));
      saved += b.length-total;
      ok++;
    }catch(e){fail++;console.log('FAIL',dir,variant,String(e).slice(0,120));}
  }
}
console.log(`ok=${ok} skip=${skip} fail=${fail} saved=${(saved/1048576).toFixed(1)}MB`);