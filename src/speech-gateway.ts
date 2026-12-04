import { config } from "./config.js";

const MAX_AUDIO = 2_200_000;
export type SpeechReason = "cancelled" | "speaker_unavailable" | "music_active" | "music_unavailable" | "unsupported_text" | "busy" | "timeout" | "recovery_required" | "synthesis_failed" | "invalid_audio" | "playback_failed" | "played";
export class SpeechFailure extends Error { constructor(readonly reason: SpeechReason) { super(reason); } }

/** Accept only a complete, bounded PCM WAV; return its audio without the container header. */
export function speechPcm(wav: Buffer): Buffer {
  const invalid = () => new SpeechFailure("invalid_audio");
  if(wav.length<44||wav.length>MAX_AUDIO||wav.toString("ascii",0,4)!=="RIFF"||wav.toString("ascii",8,12)!=="WAVE"
    ||wav.readUInt32LE(4)+8!==wav.length)throw invalid();
  let format=false,pcm:Buffer|undefined;
  for(let at=12;at+8<=wav.length;){
    const kind=wav.toString("ascii",at,at+4),size=wav.readUInt32LE(at+4),end=at+8+size;
    if(end>wav.length)throw invalid();
    if(kind==="fmt "){
      if(format||size<16||wav.readUInt16LE(at+8)!==1||wav.readUInt16LE(at+10)!==1||wav.readUInt32LE(at+12)!==24000
        ||wav.readUInt32LE(at+16)!==48000||wav.readUInt16LE(at+20)!==2||wav.readUInt16LE(at+22)!==16)throw invalid();
      format=true;
    }
    if(kind==="data"){if(pcm)throw invalid();pcm=wav.subarray(at+8,end);}
    at=end+(size%2);
    if(at===wav.length)break;
    if(at+8>wav.length)throw invalid();
  }
  if(!format||!pcm?.length||pcm.length%2||pcm.length>45*48000)throw invalid();
  return pcm;
}

export function speechText(text: string): string | undefined {
  // Preserve wording/numbers; complex content stays on WhatsApp rather than getting a model rewrite.
  if(!text.trim()||Array.from(text).length>800||/[`{}<>]|https?:\/\/|\bwww\.|\[.+\]\(/i.test(text))return;
  const plain=text.replace(/(^|\s)([*_~])([^\n*_~]+)\2(?=\s|$)/g,"$1$3").trim();
  if(/[*_~]/.test(plain)||(!config.micSpeechVoice.startsWith("h")&&/\p{Script=Devanagari}/u.test(plain)))return;
  return plain||undefined;
}

export async function synthesizeSpeech(text: string, signal?:AbortSignal): Promise<Buffer> {
  if(!config.whisperUrl||!config.whisperSecret)throw new SpeechFailure("synthesis_failed");
  const chunks:Buffer[]=[];
  try {
    const response=await fetch(new URL("/synthesize",config.whisperUrl),{method:"POST",
      headers:{authorization:`Bearer ${config.whisperSecret}`,"content-type":"application/json"},
      body:JSON.stringify({text,voice:config.micSpeechVoice}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(12_000)]):AbortSignal.timeout(12_000)});
    if(!response.ok){
      const reader=response.body?.getReader();let errorText="";
      try {if(reader){const {value}=await reader.read();if(value&&value.length<=1000)errorText=Buffer.from(value).toString();}}
      finally {await reader?.cancel().catch(()=>{});reader?.releaseLock();}
      throw new SpeechFailure(response.status===429?"busy":errorText.includes('"recovery_required"')?"recovery_required":"synthesis_failed");
    }
    if(response.headers.get("content-type")!=="audio/wav"||!response.body){await response.body?.cancel();throw new SpeechFailure("invalid_audio");}
    const reader=response.body.getReader();let size=0;
    try {while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;
      if(size>MAX_AUDIO)throw new SpeechFailure("invalid_audio");chunks.push(Buffer.from(value));}}
    finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
    const wav=Buffer.concat(chunks);try{speechPcm(wav);return wav;}catch(error){wav.fill(0);throw error;}
  } catch(error) {
    if(error instanceof SpeechFailure)throw error;
    throw new SpeechFailure(error instanceof Error&&error.name==="TimeoutError"?"timeout":"synthesis_failed");
  } finally {for(const chunk of chunks)chunk.fill(0);}
}

/** Framed complete WAV chunks allow validation before any bytes reach the speaker. */
async function* readSpeechChunks(text:string,signal:AbortSignal):AsyncGenerator<Buffer> {
  const combined=AbortSignal.any([signal,AbortSignal.timeout(12_000)]);
  const response=await fetch(new URL("/synthesize/stream",config.whisperUrl!),{method:"POST",
    headers:{authorization:`Bearer ${config.whisperSecret}`,"content-type":"application/json"},
    body:JSON.stringify({text,voice:config.micSpeechVoice}),signal:combined});
  if(!response.ok){await response.body?.cancel();throw new SpeechFailure(response.status===429?"busy":"synthesis_failed");}
  if(response.headers.get("content-type")!=="application/x-inkling-wav-stream"||!response.body){
    await response.body?.cancel();throw new SpeechFailure("invalid_audio");}
  const reader=response.body.getReader();let pending:Buffer=Buffer.alloc(0),total=0,count=0,seconds=0,complete=false;
  try {
    while(true){
      const {value,done}=await reader.read();
      if(done){if(!complete||pending.length)throw new SpeechFailure("invalid_audio");return;}
      if(complete)throw new SpeechFailure("invalid_audio");
      const merged=Buffer.concat([pending,value]);pending.fill(0);pending=merged;
      if(pending.length>MAX_AUDIO+32)throw new SpeechFailure("invalid_audio");
      while(pending.length>=4){
        const size=pending.readUInt32BE(0);
        if(size===0){
          if(!count||pending.length!==4)throw new SpeechFailure("invalid_audio");
          pending.fill(0);pending=Buffer.alloc(0);complete=true;break;
        }
        if(size<44||size>MAX_AUDIO)throw new SpeechFailure("invalid_audio");
        if(pending.length<4+size)break;
        const wav=Buffer.from(pending.subarray(4,4+size));
        const rest=Buffer.from(pending.subarray(4+size));pending.fill(0);pending=rest;
        try {
          total+=wav.length;seconds+=speechPcm(wav).length/48000;
          if(++count>8||total>MAX_AUDIO||seconds>45)throw new SpeechFailure("invalid_audio");
          yield wav;
        } finally {wav.fill(0);}
      }
    }
  } catch(error) {
    if(error instanceof SpeechFailure)throw error;
    throw new SpeechFailure(signal.aborted?"cancelled":combined.aborted?"timeout":"synthesis_failed");
  } finally {pending.fill(0);await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export async function* synthesizeSpeechChunks(text:string,signal:AbortSignal):AsyncGenerator<Buffer> {
  // Drain the bounded network response independently of speaker backpressure. Otherwise a long
  // spoken answer could hit the HTTP deadline even though synthesis had already finished.
  const local=new AbortController(),combined=AbortSignal.any([signal,local.signal]);
  const queue:Buffer[]=[];let done=false,failure:unknown,wake:(()=>void)|undefined;
  const notify=()=>{wake?.();wake=undefined;};
  const producer=(async()=>{
    try {for await(const wav of readSpeechChunks(text,combined)){queue.push(Buffer.from(wav));notify();}}
    catch(error){failure=error;}
    finally {done=true;notify();}
  })();
  try {
    while(true){
      if(signal.aborted)throw new SpeechFailure("cancelled");
      if(failure)throw failure;
      const chunk=queue.shift();
      if(chunk){try{yield chunk;}finally{chunk.fill(0);}continue;}
      if(done)return;
      await new Promise<void>(resolve=>{wake=resolve;});
    }
  } catch(error) {
    if(error instanceof SpeechFailure)throw error;
    throw new SpeechFailure(signal.aborted?"cancelled":error instanceof Error&&error.name==="TimeoutError"?"timeout":"synthesis_failed");
  } finally {local.abort();await producer;for(const chunk of queue)chunk.fill(0);}
}

