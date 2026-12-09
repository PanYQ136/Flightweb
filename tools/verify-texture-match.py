import importlib.util as u, os, io, json
from PIL import Image, ImageChops, ImageStat
spec=u.spec_from_file_location('r',r'D:\FlightWeb\flight-web\tools\restore-original-textures.py');m=u.module_from_spec(spec);spec.loader.exec_module(m)
base=r'D:\FlightWeb\档案\Doubao\实时航班-旧模型原分辨率-20261202\backup'
man=json.load(open(r'D:\FlightWeb\flight-web\tools\restore-manifest.json',encoding='utf-8'))
rows=[]
for e in man:
 t=e['target']; rel=os.path.relpath(t,r'D:\FlightWeb\flight-web\public\models'); oldp=os.path.join(base,rel)
 oj,ob=m.load_glb(oldp); nj,nb=m.load_glb(t)
 oi=m.image_list(oj,ob,os.path.dirname(oldp)); ni=m.image_list(nj,nb,os.path.dirname(t))
 for a,b in zip(oi,ni):
  if (a['w'],a['h'])==(b['w'],b['h']): continue
  ia=Image.open(io.BytesIO(a['data'])).convert('RGB').resize((256,256),Image.LANCZOS)
  ib=Image.open(io.BytesIO(b['data'])).convert('RGB').resize((256,256),Image.LANCZOS)
  mad=sum(ImageStat.Stat(ImageChops.difference(ia,ib)).mean)/3
  rows.append((round(mad,1),os.path.basename(t),a['idx'],f"{a['w']}x{a['h']}->{b['w']}x{b['h']}",a['name'][:28]))
rows.sort(reverse=True)
print('pairs',len(rows))
for r in rows[:25]: print(r)
print('--- best'); [print(r) for r in rows[-6:]]


