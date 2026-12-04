<script lang="ts">
  import { onMount } from "svelte";
  import Modal from "./lib/components/Modal.svelte";
  import { send,onTopic,offTopic } from "./lib/stores/websocket.svelte.js";
  type Prompt={nonce:string;source:string;current:string;level:string;chatId?:string};
  let prompts=$state<Prompt[]>([]), remember=$state(false);
  function decide(choice:string){
    const p=prompts.shift(); if(p)send({type:"input_decision",nonce:p.nonce,choice,remember});
    remember=false;
  }
  onMount(()=>{
    function receive(m:Record<string,unknown>){
      if(m.type==="input_classification")prompts.push(m as unknown as Prompt);
      if(m.type==="input_classification_closed")prompts=prompts.filter(p=>p.nonce!==m.nonce);
      if(m.type==="ws_disconnected")prompts=[];
    }
    onTopic("chat",receive);onTopic("shell",receive);
    return ()=>{offTopic("chat",receive);offTopic("shell",receive);};
  });
</script>
{#if prompts[0]}
  <Modal title="Input classification" onclose={()=>decide("cancel")}>
    <p>{prompts[0].source} is classified {prompts[0].level}. Adding it will raise this session from {prompts[0].current} to {prompts[0].level}.</p>
    <label><input type="checkbox" bind:checked={remember}/> Remember this choice for the remainder of this session</label>
    <div class="actions"><button class="btn btn-primary" onclick={()=>decide("ok")}>OK</button><button class="btn btn-ghost" onclick={()=>decide("cancel")}>Cancel</button>{#if prompts[0].level==="INTERNAL"}<button class="btn btn-secondary" onclick={()=>decide("ignore")}>Ignore Classification</button>{/if}</div>
  </Modal>
{/if}
<style>
  p { margin:0 0 var(--space-3); }
  .actions {display:flex;flex-wrap:wrap;gap:var(--space-2);margin-top:var(--space-4);}
</style>
