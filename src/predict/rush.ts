// Repeated bands move as a unit. Their coordinates are relative to the
// plot width and height and carry no price or time information.
function band(layer:number) {
  let lines = "", dots = "";
  for (let i=0; i<22; i++) {
    const x = (i*373+layer*117)%1000, y = (i*227+layer*71)%990;
    lines += `M${x} ${y}h${18+layer*26+i%5*12}`;
    if (i%3 === 0) dots += `M${x} ${y}h0`;
  }
  return `<g id="streaks-${layer}" fill="none" stroke-linecap="round">
    <path vector-effect="non-scaling-stroke" stroke="currentColor" stroke-width="${.6+layer*.4}" d="${lines}"/>
    <path vector-effect="non-scaling-stroke" stroke="white" stroke-width="2.5" d="${dots}"/>
  </g>
  <g id="wind-${layer}">
    <use href="#streaks-${layer}" x="-1000"/><use href="#streaks-${layer}"/><use href="#streaks-${layer}" x="1000"/>
  </g>`;
}

const layers = [0,1,2];
export const rushDefs = () => `${layers.map(band).join("")}
  <radialGradient id="glow"><stop stop-color="currentColor"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient>
  <linearGradient id="flare"><stop stop-color="currentColor" stop-opacity="0"/><stop offset=".8" stop-color="currentColor" stop-opacity=".4"/><stop offset="1" stop-color="white"/></linearGradient>
  <linearGradient id="recent" gradientUnits="userSpaceOnUse" y2="0">
    <stop stop-color="currentColor" stop-opacity="0"/><stop offset=".7" stop-color="currentColor"/><stop offset="1" stop-color="white"/>
  </linearGradient>
  <g id="comet">
    <path fill="url(#flare)" d="M-200 0 Q-40 -2 0 -6 V6 Q-40 2 -200 0"/>
    <circle r="39" fill="url(#glow)" opacity=".6"/>
    <ellipse rx="58" ry="4" fill="url(#glow)"/>
  </g>`;

type Mark = (tag:"use"|"path"|"circle", attrs:Record<string,string|number>, style:string)=>SVGElement;
type Plot = {
  key:string; latest:number; gap:boolean; prior:number|undefined; change:number; crossing:boolean;
  stamp:number; closed:boolean; recentStart:number; left:number; width:number; top:number; bottom:number; x:(ms:number)=>number;
};

export function rushMotion() {
  let round = "", time = 0, impulse = 0, started = 0;
  let wave: {time:number; stamp:number}|undefined;
  return {
    reset() { round = ""; wave = undefined; impulse = 0; },
    draw(mark:Mark, plot:Plot) {
      const {key,latest,gap,prior,change,crossing,stamp,closed,left,width,top,bottom,x} = plot;
      if (gap || key !== round) this.reset();
      else if (prior === time) {
        impulse = Math.min(1,Math.abs(change)*.7);
        started = stamp;
        if (crossing) wave = {time:latest,stamp};
      }
      round = key;
      time = latest;
      if (gap) return;
      const wind = layers.map(i => mark("use",{href:"#wind-"+i},"wind"));
      const size = Math.max(.55,Math.min(1.3,width/980));
      const gradient = document.getElementById("recent")!;
      const start = x(plot.recentStart);
      gradient.setAttribute("x1",String(start));
      const comet = mark("use",{href:"#comet"},"comet");
      const sparks = Array.from({length:8},(_,i) => mark("path",{
        d:"M0 0l-15 -3 M-7 3l-8 2 M-22 -4h-5 M-31 2h-2",
        stroke:i%3 ? "currentColor" : "white"
      },"spark"));
      const ring = wave && mark("circle",{cx:x(wave.time),cy:(top+bottom)/2},"wave");
      let px = 0, py = 0;
      return (now:number, tipX=px, tipY=py) => {
        if (tipX !== px) {
          px = tipX;
          gradient.setAttribute("x2",String(Math.max(start+1,px)));
        }
        py = tipY;
        const power = Math.min(1,(closed ? .4 : 0)+impulse*Math.max(0,1-(now-started)/600));
        for (let i=0; i<wind.length; i++) {
          const phase = now*(.00027+i*.00024)%1;
          const band = wind[i]!;
          band.setAttribute("transform",`translate(${left-phase*width} ${top}) scale(${width/1000} ${(bottom-top)/1000})`);
          band.setAttribute("opacity",String((.05+i*.04)*(1+power*.6)));
        }
        const scale = size*(1+power*.32);
        comet.setAttribute("transform",`translate(${px} ${py}) scale(${scale})`);
        for (let i=0; i<sparks.length; i++) {
          const age = (now*(.0015+i*.00012)+i*.39)%1;
          const spread = (i%2 ? 1 : -1)*(5+age*(12+i*4)*(1+power));
          sparks[i]!.setAttribute("transform",`translate(${px-age*170*scale} ${py+spread*size}) scale(${scale})`);
          sparks[i]!.setAttribute("opacity",String(.85*(1-age)**2));
        }
        if (wave && ring) {
          const t = Math.min(1,(now-wave.stamp)/600);
          ring.setAttribute("r",String(6+42*(1-(1-t)**3)));
          ring.setAttribute("opacity",String(.8*(1-t)));
          if (t === 1) wave = undefined;
        }
      };
    }
  };
}
