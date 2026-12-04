import { join } from "@std/path";
import { resolveBaseDir } from "../../cli/config/paths.ts";
import type { FileContentBlock } from "./content.ts";

const transcribeScript=`import sys,json,os
from faster_whisper import WhisperModel
model=WhisperModel(os.getenv("TRIGGERFISH_WHISPER_MODEL","base.en"),device="cpu",compute_type="int8",cpu_threads=4,local_files_only=True)
segments,info=model.transcribe(sys.argv[1],beam_size=2)
for segment in segments:
 print("[%02d:%02d] %s"%(int(segment.start//60),int(segment.start%60),segment.text.strip()))
`;

/** Keep the recording and speech recognition model local to the gateway. */
export async function transcribeAttachment(file:FileContentBlock) {
  const path=await Deno.makeTempFile({suffix:"."+file.name.split(".").at(-1),prefix:"tf-audio-"});
  try {
    await Deno.writeFile(path,Uint8Array.fromBase64(file.data));
    const privatePython=join(resolveBaseDir(),"voice",Deno.build.os==="windows"?"Scripts/python.exe":"bin/python");
    const python=await Deno.stat(privatePython).then(()=>privatePython,()=>"python3");
    const result=await new Deno.Command(python,{args:["-I","-c",transcribeScript,path],stdout:"piped",stderr:"null",env:{HF_HUB_OFFLINE:"1"},signal:AbortSignal.timeout(180_000)}).output();
    if(!result.success)throw Error("Local speech recognition unavailable.");
    return new TextDecoder().decode(result.stdout).trim();
  } finally {await Deno.remove(path);}
}
