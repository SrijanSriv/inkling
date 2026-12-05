import { speechPcm, speechText, synthesizeSpeech, synthesizeSpeechChunks, SpeechFailure, type SpeechReason as Reason } from "./speech-gateway.js";
export { speechPcm, speechText, synthesizeSpeech, synthesizeSpeechChunks } from "./speech-gateway.js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { config, getUsers } from "./config.js";
import { chatFile } from "./store.js";
import { readSealedJson, writeSealedJson } from "./vault.js";
import { requestMusic } from "./music-client.js";
import { log } from "./log.js";
import { SpeechPreparation, type VoicePreparation, type PreparedOpening } from "./speech-preparation.js";

const exec = promisify(execFile);
const MAX_AUDIO = 2_200_000;
const voices = new Set(["af_bella", "af_nicole", "am_eric", "hf_alpha"]);
type State = "off" | "ready" | "synthesizing" | "speaking" | "unavailable";

async function speakerReady(): Promise<void> {
  try {
    if(!config.micSpeechSink||config.micSpeechSink==="auto_null")throw new Error();
    const {stdout}=await exec("pw-dump",[],{timeout:1500,maxBuffer:4*1024*1024});
    const nodes=JSON.parse(stdout) as {info?:{props?:Record<string,unknown>;params?:{Props?:{mute?:boolean;channelVolumes?:number[]}[]}}}[];
    const node=nodes.find(n=>n.info?.props?.["node.name"]===config.micSpeechSink&&n.info?.props?.["media.class"]==="Audio/Sink");
    const props=node?.info?.params?.Props;
    if(!node||!props?.length||props.some(p=>p.mute===true)||!props.some(p=>p.channelVolumes?.some(v=>v>0)))throw new Error();
  } catch {throw new SpeechFailure("speaker_unavailable");}
}

async function musicQuiet(): Promise<void> {
  if(!config.musicSocket)return;
  try {
    const result=await requestMusic(config.musicSocket,{id:randomUUID(),action:"status"},1200);
    const playback=(result.data as {playback?:string})?.playback;
    if(!result.ok||!playback)throw new Error();
    if(["playing","buffering","loading"].includes(playback))throw new SpeechFailure("music_active");
  } catch(error) {throw error instanceof SpeechFailure?error:new SpeechFailure("music_unavailable");}
}

export function playSpeech(pcm:Buffer,signal:AbortSignal,started:()=>void):Promise<void> {
  return playSpeechChunks((async function*(){yield pcm;})(),signal,started);
}

/** One process for the whole utterance, with bounded stream backpressure and cancellation. */
export async function playSpeechChunks(chunks:AsyncIterable<Buffer>,signal:AbortSignal,started:()=>void):Promise<void> {
  const iterator=chunks[Symbol.asyncIterator]();
  let child:ReturnType<typeof spawn>|undefined,kill:NodeJS.Timeout|undefined,timeout:NodeJS.Timeout|undefined;
  const stop=()=>{child?.kill("SIGTERM");kill??=setTimeout(()=>child?.kill("SIGKILL"),1000);kill.unref();};
  const abort=()=>stop();signal.addEventListener("abort",abort,{once:true});
  try {
    const first=await iterator.next();
    if(first.done||signal.aborted)throw new SpeechFailure("cancelled");
    child=spawn("pw-play",["--target",config.micSpeechSink!,"--properties","{ node.dont-reconnect = true node.dont-fallback = true }",
      "--raw","--rate","24000","--channels","1","--format","s16","-"],{stdio:["pipe","ignore","ignore"]});
    const player=child;let ended=false,failed=false;
    const closed=new Promise<void>((resolve,reject)=>{
      player.once("error",()=>{failed=true;reject(new SpeechFailure("playback_failed"));});
      player.once("close",code=>{ended=true;signal.aborted||code!==0?reject(new SpeechFailure(signal.aborted?"cancelled":"playback_failed")):resolve();});
    });
    void closed.catch(()=>{});
    player.stdin!.on("error",()=>{failed=true;stop();});
    player.once("spawn",()=>{if(signal.aborted)stop();else started();});
    timeout=setTimeout(stop,50_000);timeout.unref();
    let total=0;
    const write=async(pcm:Buffer)=>{
      total+=pcm.length;
      if(signal.aborted||ended||failed)throw new SpeechFailure(signal.aborted?"cancelled":"playback_failed");
      if(!pcm.length||pcm.length%2||total>45*48000)throw new SpeechFailure("invalid_audio");
      // Wait for the write callback before releasing/zeroing this producer-owned buffer.
      await new Promise<void>((resolve,reject)=>{
        const cancel=()=>reject(new SpeechFailure("cancelled"));signal.addEventListener("abort",cancel,{once:true});
        player.stdin!.write(pcm,error=>{signal.removeEventListener("abort",cancel);error?reject(new SpeechFailure("playback_failed")):resolve();});
      });
    };
    await write(first.value);
    while(true){const next=await iterator.next();if(next.done)break;await write(next.value);}
    player.stdin!.end();await closed;
  } catch(error) {stop();throw error;}
  finally {signal.removeEventListener("abort",abort);clearTimeout(timeout);
    try{await iterator.return?.();}finally{if(child&&!child.killed)child.kill("SIGTERM");
      if(kill){if(child?.exitCode!==null||child?.signalCode)clearTimeout(kill);else child?.once("close",()=>clearTimeout(kill));}}}
}

export type RoomSpeechDependencies = {
  muted: ()=>boolean;
  ready?: ()=>Promise<void>;
  quiet?: ()=>Promise<void>;
  synthesize?: (text:string,signal?:AbortSignal)=>Promise<Buffer>;
  stream?: (text:string,signal:AbortSignal)=>AsyncIterable<Buffer>;
  playChunks?: (chunks:AsyncIterable<Buffer>,signal:AbortSignal,started:()=>void)=>Promise<void>;
  play?: (pcm:Buffer,signal:AbortSignal,started:()=>void)=>Promise<void>;
};

/** One current physical turn; no pending audio survives restart and no speech backlog exists. */
export class RoomSpeech {
  private enabled=false;
  private flow:"current"|"early"="current";
  private preparation?:SpeechPreparation;
  private state:State="off";
  private reason?:Reason;
  private turn?:{owner:string;id:string;used:boolean;at:number;flow:"current"|"early"};
  private active?:AbortController;
  private working=false;
  private filler?:Buffer;
  private fillerLoaded=false;
  private fillerTimer?:NodeJS.Timeout;
  private fillerAbort?:AbortController;
  private fillerPlaying?:Promise<void>;
  constructor(private deps:RoomSpeechDependencies){
    const owner=getUsers().find(u=>u.owner);
    if(owner){
      const saved=readSealedJson<{enabled:boolean;flow?:string}>(chatFile(owner.id,"mic-speech.json"),{enabled:false});
      if(this.configured())this.enabled=saved.enabled===true;
      if(saved.flow==="early")this.flow="early";
    }
    this.state=this.enabled?"ready":"off";
    if(this.enabled&&this.flow==="current")void this.warmFiller();
  }
  private configured(){return config.micSpeech&&config.micMuteSwitch&&config.micConversation&&!!config.micSpeechSink
    &&voices.has(config.micSpeechVoice)&&!!config.whisperUrl&&!!config.whisperSecret;}
  private owner(id:string){return getUsers().some(u=>u.id===id&&u.owner);}
  status(){return {state:this.state,flow:this.flow,reason:this.reason,detail:this.reason?.replaceAll("_"," ")};}
  flowCommand(owner:string,flow:"current"|"early"|"status"):string {
    if(!this.owner(owner))throw new Error("Room speech controls are owner-only in private chat.");
    if(flow!=="status"){
      const saved=readSealedJson<{enabled:boolean;flow?:string}>(chatFile(owner,"mic-speech.json"),{enabled:this.enabled});
      writeSealedJson(chatFile(owner,"mic-speech.json"),{...saved,flow});
      this.interrupt();this.flow=flow;
      if(this.enabled&&flow==="current")void this.warmFiller();
    }
    return this.flow==="early"
      ? "Mic flow: early. Opening audio prepares during the answer, then plays after the final checks. No starting filler. WhatsApp text stays on. Switch back with /mic flow current."
      : "Mic flow: current. Your existing checked-answer speech and configured starting filler are unchanged. Switch with /mic flow early.";
  }
  command(owner:string,action:"on"|"off"|"status"):string {
    if(!this.owner(owner))throw new Error("Room speech controls are owner-only in private chat.");
    if(action==="status")return `Room speech: ${this.state}${this.reason?` (${this.reason.replaceAll("_"," ")})`:""}. Flow: ${this.flow}. ${this.configured()?"Physical mic replies only; WhatsApp text stays on.":"Installation is not configured."}`;
    if(action==="on"&&!this.configured())throw new Error("Configure the room speech gateway, voice and speaker first.");
    writeSealedJson(chatFile(owner,"mic-speech.json"),{enabled:action==="on",flow:this.flow});
    this.enabled=action==="on";this.interrupt();
    if(this.enabled&&this.flow==="current")void this.warmFiller();
    return this.enabled?"Room speech is on for your physical mic replies. Answers will be audible in the room; WhatsApp text stays on.":"Room speech is off. Mic replies still go to WhatsApp.";
  }
  interrupt():void {this.turn=undefined;this.preparation?.cancel();this.preparation=undefined;this.active?.abort();void this.stopFiller();this.state=this.enabled?"ready":"off";this.reason="cancelled";}
  cancelTurn(owner:string,id:string):void {if(this.turn?.owner===owner&&this.turn.id===id)this.interrupt();}
  private async warmFiller():Promise<void> {
    if(!config.micSpeechFiller||this.fillerLoaded||!this.configured())return;
    this.fillerLoaded=true;
    let wav:Buffer|undefined;
    try {
      if(config.micSpeechFillerFile){
        if(statSync(config.micSpeechFillerFile).size>160_000)throw new SpeechFailure("invalid_audio");
        wav=readFileSync(config.micSpeechFillerFile);
      } else wav=await (this.deps.synthesize??synthesizeSpeech)("Okay, let’s see.");
      const pcm=speechPcm(wav);
      if(pcm.length>48000*2.5)throw new SpeechFailure("invalid_audio");
      this.filler=Buffer.from(pcm);
      for(let at=0;at<this.filler.length;at+=2)this.filler.writeInt16LE(Math.round(this.filler.readInt16LE(at)*.45),at);
      log.info("room speech acknowledgement cached");
    } catch {log.info("room speech acknowledgement unavailable; normal replies unchanged");}
    finally {wav?.fill(0);}
  }
  private async stopFiller():Promise<void> {
    clearTimeout(this.fillerTimer);this.fillerTimer=undefined;this.fillerAbort?.abort();
    await this.fillerPlaying?.catch(()=>{});
  }
  sealed(owner:string,id:string):void {
    const turn=this.turn;
    if(!config.micSpeechFiller||!turn||turn.flow!=="current"||turn.owner!==owner||turn.id!==id)return;
    clearTimeout(this.fillerTimer);
    this.fillerTimer=setTimeout(()=>{
      this.fillerTimer=undefined;
      const valid=()=>this.turn===turn&&this.enabled&&this.owner(owner)&&this.deps.muted();
      if(!this.filler||!valid()||this.state==="speaking")return;
      const abort=new AbortController();this.fillerAbort=abort;
      this.fillerPlaying=(async()=>{
        let audio:Buffer|undefined;
        try {
          await (this.deps.ready??speakerReady)();await (this.deps.quiet??musicQuiet)();
          if(!valid()||abort.signal.aborted||this.state==="speaking")return;
          audio=Buffer.from(this.filler!);
          await (this.deps.play??playSpeech)(audio,abort.signal,()=>log.info({id},"room speech acknowledgement started"));
        } catch { /* Optional acknowledgement must never fail the actual reply. */ }
        finally {audio?.fill(0);if(this.fillerAbort===abort){this.fillerAbort=undefined;this.fillerPlaying=undefined;}}
      })();
    },1000);this.fillerTimer.unref();
  }
  capture(owner:string,id:string,physical:boolean):void {
    this.interrupt();
    if(physical&&this.configured()&&this.enabled&&this.owner(owner))this.turn={owner,id,used:false,at:Date.now(),flow:this.flow};
  }
  prepare(owner:string,id:string):VoicePreparation|undefined {
    const turn=this.turn;
    if(!turn||turn.used||turn.flow!=="early"||turn.owner!==owner||turn.id!==id||this.working)return;
    const valid=()=>this.turn===turn&&this.enabled&&this.owner(owner)&&this.deps.muted()&&Date.now()-turn.at<120_000;
    if(!valid())return;
    if(this.preparation)return this.preparation;
    const preparation=new SpeechPreparation(speechText,async(text,signal)=>{
      await (this.deps.ready??speakerReady)();await (this.deps.quiet??musicQuiet)();
      if(!valid()||signal.aborted)throw new SpeechFailure("cancelled");
      const started=Date.now();
      const wav=await (this.deps.synthesize??synthesizeSpeech)(text,signal);
      try{speechPcm(wav);if(!valid()||signal.aborted)throw new SpeechFailure("cancelled");}
      catch(error){wav.fill(0);throw error;}
      log.info({id,synthesisMs:Date.now()-started,bytes:wav.length},"room speech opening prepared");
      return wav;
    });
    this.preparation=preparation;
    return preparation;
  }
  async reply(owner:string,id:string,text:string,doneAt?:number):Promise<void> {
    const turn=this.turn;
    if(!turn||turn.used||turn.owner!==owner||turn.id!==id)return;
    turn.used=true;
    const preparation=this.preparation;this.preparation=undefined;
    const valid=()=>this.turn===turn&&this.enabled&&this.configured()&&this.owner(owner)&&this.deps.muted()&&Date.now()-turn.at<120_000;
    if(!valid()){preparation?.cancel();await this.stopFiller();return;}
    const speech=speechText(text);
    if(!speech){preparation?.cancel();await this.stopFiller();this.state="unavailable";this.reason="unsupported_text";return;}
    if(this.working){preparation?.cancel();await this.stopFiller();this.state="unavailable";this.reason="busy";return;}
    this.working=true;const abort=new AbortController();this.active=abort;
    const cancelPreparation=()=>preparation?.cancel();abort.signal.addEventListener("abort",cancelPreparation,{once:true});
    let wav:Buffer|undefined,prepared:PreparedOpening|undefined,watch:NodeJS.Timeout|undefined,checking=false;
    const started=Date.now();
    const ready=async()=>{await (this.deps.ready??speakerReady)();await (this.deps.quiet??musicQuiet)();};
    try {
      await ready();if(!valid())throw new SpeechFailure("cancelled");
      this.state="synthesizing";this.reason=undefined;
      const synthAt=Date.now();
      const watchPlayback=()=>{
        watch=setInterval(()=>{if(checking)return;checking=true;
          void (async()=>{try {if(!valid())throw new SpeechFailure("cancelled");await ready();}
            catch {abort.abort();}finally{checking=false;}})();},1000);watch.unref();
      };
      const playbackStarted=()=>{
        if(!valid()){abort.abort();return;}
        this.state="speaking";log.info({id,firstPlaybackMs:Date.now()-started,
          muteToPlaybackMs:doneAt===undefined?undefined:Math.max(0,Date.now()-doneAt)},"room speech playback started");
      };
      prepared=await preparation?.take(speech);
      if(!valid()||abort.signal.aborted){prepared?.wav.fill(0);throw new SpeechFailure("cancelled");}
      if(preparation)log.info({id,reused:!!prepared},"room speech opening reconciled");
      if(config.micSpeechStreaming||prepared){
        const thisRoom=this;
        const remainder=prepared?speech.slice(prepared.text.length).trimStart():speech;
        const stream=this.deps.stream??synthesizeSpeechChunks;
        const source=async function*(){
          try{if(prepared)yield prepared.wav;
            if(remainder)yield* stream(remainder,abort.signal);
          }finally{prepared?.wav.fill(0);}
        };
        const pcmChunks=async function*(){
          let count=0,bytes=0,seconds=0;
          for await(const chunk of source()){
            try {
              const pcm=speechPcm(chunk);bytes+=chunk.length;seconds+=pcm.length/48000;
              if(count>=8||bytes>MAX_AUDIO||seconds>45)throw new SpeechFailure("invalid_audio");
              if(!valid())throw new SpeechFailure("cancelled");
              if(count++===0){await thisRoom.stopFiller();await ready();if(!valid())throw new SpeechFailure("cancelled");
                log.info({id,firstChunkMs:Date.now()-synthAt,bytes:chunk.length},"room speech first chunk ready");}
              yield pcm;
            } finally {chunk.fill(0);}
          }
          log.info({id,feedMs:Date.now()-synthAt,bytes,chunks:count},"room speech stream completed");
        };
        watchPlayback();await (this.deps.playChunks??playSpeechChunks)(pcmChunks(),abort.signal,playbackStarted);
      } else {
        wav=await (this.deps.synthesize??synthesizeSpeech)(speech);
        log.info({id,synthesisMs:Date.now()-synthAt,bytes:wav.length},"room speech synthesized");
        const pcm=speechPcm(wav);await this.stopFiller();await ready();if(!valid())throw new SpeechFailure("cancelled");
        watchPlayback();await (this.deps.play??playSpeech)(pcm,abort.signal,playbackStarted);
      }
      if(abort.signal.aborted)throw new SpeechFailure("cancelled");
      if(this.turn===turn){this.state=this.enabled?"ready":"off";this.reason="played";}
      log.info({id,totalMs:Date.now()-started},"room speech playback completed");
    } catch(error) {
      const reason=error instanceof SpeechFailure?error.reason:"playback_failed";
      if(this.turn===turn){this.state=this.enabled?(reason==="cancelled"?"ready":"unavailable"):"off";this.reason=reason;}
      log.info({id,reason},"room speech skipped or stopped");
    } finally {prepared?.wav.fill(0);preparation?.cancel();abort.signal.removeEventListener("abort",cancelPreparation);if(this.turn===turn)await this.stopFiller();clearInterval(watch);wav?.fill(0);if(this.active===abort)this.active=undefined;this.working=false;}
  }
}
