#!/usr/bin/env node
// QA-only wrapper around official native RTC worker. No remote traffic or credential handling.
// Release ICE candidates after the caller/answer's initial gathering windows. Strip early SDP
// candidates, representing valid trickle-ICE peers whose candidates were not present in SDP.
import {spawn} from 'node:child_process'
const worker=spawn(process.env.QA_REAL_RTC_WORKER,[],{stdio:['pipe','pipe','pipe']})
process.stdin.pipe(worker.stdin);worker.stdin.on('error',()=>{});worker.stderr.pipe(process.stderr)
let buf=Buffer.alloc(0),role,hold=[],delayOpen=false;const delayed=process.env.QA_LATE_ICE==='1'
function encode(obj){const data=Buffer.from(JSON.stringify(obj)),hdr=Buffer.alloc(5);hdr.writeUInt32BE(1+data.length);hdr[4]=1;return Buffer.concat([hdr,data])}
function out(frame){if(process.stdout.writable)process.stdout.write(frame)}
function release(){delayOpen=true;for(const x of hold)out(x);hold=[];process.stderr.write('QA releasing '+role+' candidates after initial offer/answer window\n')}
worker.stdout.on('data',chunk=>{
 buf=Buffer.concat([buf,chunk]);while(buf.length>=4){const n=buf.readUInt32BE();if(buf.length<4+n)break
 const frame=buf.subarray(0,n+4);buf=buf.subarray(n+4)
 if(!delayed||frame[4]!==1){out(frame);continue}
 const o=JSON.parse(frame.subarray(5))
 if(o.t==='ice'&&!delayOpen){hold.push(frame);continue}
 if(o.t==='offer'||o.t==='answer'){
  role=o.t; o.sdp=o.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gm,'')
  out(encode(o)); setTimeout(release,role==='offer'?350:500);continue
 }
 out(frame)
 }
})
worker.on('exit',(code,signal)=>process.exit(code??1))
const stop=()=>{worker.kill('SIGTERM')};process.on('SIGTERM',stop);process.on('SIGINT',stop)
process.stdout.on('error',stop)
