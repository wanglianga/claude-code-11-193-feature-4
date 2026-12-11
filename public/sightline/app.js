const $ = id => document.getElementById(id);
const list = Array.from({length:8},(_,index)=>'B-07-'+String(5+index).padStart(2,'0'));
list.push('G-07-05');
let open=false;
let seq=0;
let shown=null;
let finish=0;
let begin=0;
const canvas=$('map');
const ctx=canvas.getContext('2d');

for(const seat of list){
  const option=document.createElement('option');
  option.value=seat;
  option.textContent=seat;
  $('seat').append(option);
}

async function geometry(seat) {
  if(seat.startsWith('B')&&seat!=='B-07-12'){
    const data=await (await fetch('B-07.json')).json();
    return data.find(item=>item.seat===seat);
  }
  return (await fetch(seat+'.json')).json();
}

function draw(view,seat){
  ctx.fillStyle='#d6e1d4';
  ctx.fillRect(0,0,700,315);
  ctx.fillStyle='#e9ce8e';
  ctx.fillRect(45,82,610,166);
  for(const strip of view.mesh){
    for(const [x,y,tone] of strip){
      ctx.fillStyle=`rgb(${tone+96},${tone+81},${tone+66})`;
      ctx.fillRect(x,y,1,2);
    }
  }
  ctx.fillStyle='#493520';
  ctx.save();
  ctx.beginPath();
  ctx.rect(45,82,610,166);
  ctx.clip();
  const [eyeX,eyeY,eyeZ]=view.viewpoint;
  for(const [x,y,z,width,height] of view.barriers){
    const depth=z-eyeZ;
    if(depth<=0) continue;
    const scale=300/depth;
    ctx.fillRect(350+(x-eyeX)*scale,140+(y-eyeY)*scale,width*scale,height*scale);
  }
  ctx.restore();
  ctx.fillStyle='#162620';
  ctx.font='19px system-ui';
  ctx.fillText(seat,15,30);
}

function current(request,seat){
  return open;
}

async function show(){
  const request=++seq;
  const seat=$('seat').value;
  begin=performance.now();
  $('status').textContent=`准备 ${seat}`;
  try {
    const view=await geometry(seat);
    if (!current(request,seat)) return;
    draw(view,$('seat').value);
    canvas.hidden=false;
    shown=view.seat;
    finish=performance.now();
    $('status').textContent=`视线 ${$('seat').value}`;
  } catch {
    if (!current(request,seat)) return;
    $('status').textContent=`${seat} 图件不可用`;
    shown=null;
    canvas.hidden=true;
  }
}

$('seat').onchange=()=>{if (open) show()};
$('open').onclick=()=>{open=true;show()};
$('close').onclick=()=>{open=false;seq++;canvas.hidden=true;shown=null;$('status').textContent='预览已关'};
window.sightlineState=()=>({open,shown,finish,begin,seat:$('seat').value});
