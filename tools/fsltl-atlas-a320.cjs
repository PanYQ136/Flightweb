const sharp=require("sharp");
const SRC="C:/fsltl_work/orig/a320_CCA_orig.png";
const OUT=process.argv[2];
const T=4096;
const SWAP=process.argv.includes("--swapband");
const FLOP=process.argv.includes("--flop");
const L={x:0,w:2680,vTop:0.862,vBot:0.745};
const R={x:0,w:2680,vTop:0.940,vBot:0.868};
const V={x:0.035*T,w:0.102*T,vTop:0.184,vBot:0.040};
const W={x:0.560*T,w:0.430*T,vTop:0.285,vBot:0.100};
const E={x:0.750*T,w:0.175*T,vTop:0.760,vBot:0.400};
const D={bodyL:{x:0,y:2560,w:2680,h:471},bodyR:{x:0,y:2048,w:2680,h:471},vtail:{x:2703,y:3072,w:552,h:983},wing:{x:0,y:1475,w:2680,h:512},eng:{x:2703,y:1475,w:716,h:1475}};
function rect(s){const t=Math.round((1-s.vTop)*T),b=Math.round((1-s.vBot)*T);return{left:Math.round(s.x),top:t,width:Math.round(s.w),height:b-t};}
(async()=>{
const vr=rect(V);
const probe=await sharp(SRC).extract(vr).raw().toBuffer({resolveWithObject:true});
const pch=probe.info.channels;
let red=0,n=0;
for(let i=0;i<probe.data.length;i+=pch*4){n++;if(probe.data[i]>140&&probe.data[i+1]<90&&probe.data[i+2]<90)red++;}
const vpct=red/Math.max(n,1)*100;
console.log("V_SRC red%",vpct.toFixed(2));
if(vpct<5){console.error("ABORT: V_SRC 红像素 < 5%，坐标可能写错");process.exit(1);}
const pieces=[];
const add=async(s,d,fl)=>{let im=sharp(SRC).extract(rect(s)).resize(d.w,d.h,{fit:"fill"});if(fl)im=im.flop();const b=await im.png().toBuffer();pieces.push({input:b,left:d.x,top:T-d.y-d.h});};
await add(L,D.bodyL,FLOP);
await add(L,D.bodyR,true);
await add(V,D.vtail,false);
await add(W,D.wing,false);
await add(E,D.eng,false);
const base=await sharp({create:{width:T,height:T,channels:4,background:{r:236,g:236,b:238,alpha:1}}}).png().toBuffer();
await sharp(base).composite(pieces).png().toFile(OUT);
console.log("atlas ->",OUT,SWAP?"swap":"",FLOP?"flop":"");
})();

