<script lang="ts">
  type Image = {png:string; width:number; height:number};
  type Box = {x:number; y:number; width:number; height:number};
  let {image, reply}: {image: Image; reply:(answer:string|null)=>void}=$props();
  let layer: HTMLCanvasElement;
  let start: {x:number;y:number}|null=$state(null);
  let box: Box|null=$state(null);
  let note=$state("");
  let marks: Array<Box & {note:string}>=$state([]);
  function point(event:PointerEvent) {
    const bounds=layer.getBoundingClientRect();
    return {x:Math.max(0,Math.min(image.width,Math.round((event.clientX-bounds.left)*image.width/bounds.width))),
      y:Math.max(0,Math.min(image.height,Math.round((event.clientY-bounds.top)*image.height/bounds.height)))};
  }
  function begin(event:PointerEvent) {
    if (event.button!==0 || marks.length>=4) return;
    layer.setPointerCapture(event.pointerId); start=point(event); box=null;
  }
  function move(event:PointerEvent) {
    if(!start) return;
    const end=point(event);
    box={x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),width:Math.abs(start.x-end.x),height:Math.abs(start.y-end.y)};
  }
  function add() {
    if(!box || !box.width || !box.height || !note.trim() || marks.length>=4) return false;
    marks=[...marks,{...box,note:note.trim()}]; box=null; note="";
    return true;
  }
  function shade(area:Box) {
    return `left:${100*area.x/image.width}%;top:${100*area.y/image.height}%;width:${100*area.width/image.width}%;height:${100*area.height/image.height}%`;
  }
</script>
<div class="review">
  <strong>Review this screenshot</strong>
  <div class="image">
    <img src={"data:image/png;base64,"+image.png} alt="Managed page ready for annotation" />
    <canvas bind:this={layer} width={image.width} height={image.height} aria-label="Drag to mark a region of the screenshot"
      onpointerdown={begin} onpointermove={move} onpointerup={(e)=>{move(e);start=null;}} onpointercancel={()=>{start=null;box=null;}}></canvas>
    {#each marks as mark,i}
      <span style={shade(mark)}>{i+1}</span>
    {/each}
    {#if box}<span style={shade(box)}>{marks.length+1}</span>{/if}
  </div>
  <label>Drag to select an area, then describe it
    <input bind:value={note} maxlength="500" />
  </label>
  <details><summary>Enter coordinates using the keyboard</summary>
    <label>Region (x,y,width,height), within {image.width} × {image.height}
      <input oninput={(e)=>{
        const parts=e.currentTarget.value.split(",").map(Number);
        if(parts.length===4&&parts.every(Number.isSafeInteger)){
          const [x,y,width,height]=parts;
          box=x>=0&&y>=0&&width>0&&height>0&&x+width<=image.width&&y+height<=image.height?{x,y,width,height}:null;
        } else box=null;
      }} />
    </label>
  </details>
  {#each marks as mark,i}
    <div>{i+1}. {mark.note} <button type="button" onclick={()=>marks=marks.filter((_,n)=>n!==i)}>Remove</button></div>
  {/each}
  <button type="button" disabled={!box?.width || !box?.height || !note.trim() || marks.length>=4} onclick={add}>Add region</button>
  <button type="button" disabled={!marks.length && (!box?.width || !box?.height || !note.trim())}
    onclick={()=>{if(note.trim()) {if(!add())return;} if(marks.length) reply(JSON.stringify(marks));}}>Send feedback</button>
  <button type="button" onclick={()=>reply(null)}>Skip</button>
</div>
<style>
  .review {max-height:60vh; overflow:auto; padding:var(--space-2)}
  .image {width:fit-content; max-width:100%; position:relative; line-height:0}
  img {display:block;max-width:100%;max-height:36vh;object-fit:contain}
  canvas {position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:crosshair}
  span {position:absolute;pointer-events:none;border:2px solid var(--annotation-stroke);color:white;background:var(--annotation-fill);line-height:1}
  label {display:block;margin:6px 0}
</style>
