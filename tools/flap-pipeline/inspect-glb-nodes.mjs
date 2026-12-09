import fs from 'node:fs';
function readGlbJson(buf){let o=12;while(o<buf.length){const l=buf.readUInt32LE(o),t=buf.readUInt32LE(o+4);if(t===0x4e4f534a)return JSON.parse(buf.subarray(o+8,o+8+l).toString());o+=8+l}}
const file=process.argv[2], term=process.argv[3]||'';
const g=readGlbJson(fs.readFileSync(file));
g.nodes.forEach((n,i)=>{const name=n.name||'';if(!term||name.toLowerCase().includes(term.toLowerCase())) console.log(i,name,'T',n.translation,'R',n.rotation,'M',!!n.matrix,'mesh',n.mesh,'children',n.children)});
