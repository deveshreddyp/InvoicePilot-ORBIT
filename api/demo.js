// Public exercise. Only a numeric seed and one of two generated IDs are accepted.
// No uploads, billing APIs, remote model calls, cookies or cross-request storage.
import { openLedger } from '../pilot.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

export function scenario(seed) {
  if(!Number.isInteger(seed)||seed<1||seed>99999)throw Error('Invalid seed');
  const amount=250000+((seed*7919)%28750)*100;
  const suffix=String(seed).padStart(5,'0');
  const bill={customer:'Aster',paise:amount,disputed:false};
  return {
    asOf:'2026-12-30',
    invoices:[
      {...bill,id:'INV-'+suffix+'-A',due:'2026-12-12'},
      {...bill,id:'INV-'+suffix+'-B',due:'2026-12-21'},
      {id:'OTHER-'+suffix,customer:'Meridian',paise:1200000,due:'2026-12-18',disputed:false}
    ],
    receipts:[
      {id:'TX-'+suffix,invoice:null,customer:'Aster',note:'NEFT received for December services.',paise:amount,date:'2026-12-29'},
      {id:'CLEARED-'+suffix,invoice:'OTHER-'+suffix,customer:'Meridian',paise:1200000,date:'2026-12-15'}
    ]
  };
}

export async function replay(seed,choice) {
  const data=scenario(seed);
  const choices=data.invoices.slice(0,2).map(i=>i.id);
  if(choice!==undefined && !choices.includes(choice))throw Error('Invalid choice');
  const folder=mkdtempSync(join(tmpdir(),'invoicepilot-'));
  const path=join(folder,'demo.sqlite');
  let db;
  try{
    db=openLedger(path);
    const key=db.create(data);
    const finish=async()=>{let s=db.state(key);while(s.pending.length)s=await db.step(key);return s};
    const initial=await finish();
    const [plan]=initial.clarifications;
    const {traceId,steps,guard,tracing}=initial.done[0];
    const held=initial.done.filter(r=>r.decision==='Review'&&!r.draft).length;
    if(held!==2 || initial.done.some(r=>r.draft) || plan?.options.length!==2 || plan.suggested!==null)
      throw Error('Unexpected initial state');
    const response={seed,choices,receipt:data.receipts[0],plan,before:{traceId,steps,guard,tracing,held}};
    if(choice===undefined) return response;
    const request={receipt:plan.receipt,invoice:choice,evidence:'DEMO-'+seed,revision:initial.revision,confirmed:true};
    const changed=db.resolve(key,request);
    db.close();
    db=null;
    db=openLedger(path);
    const restored=db.state(key);
    const restartVerified=isDeepStrictEqual(changed,restored);
    const final=await finish();
    const repeat=db.resolve(key,request);
    const duplicateSafe=isDeepStrictEqual(final,repeat)&&isDeepStrictEqual(final,await db.step(key));
    const preserved=final.done.filter(r=>initial.done.some(old=>isDeepStrictEqual(old,r))).length;
    const rechecked=final.done.length-preserved;
    const drafts=final.done.filter(r=>r.draft);
    const draftPaise=drafts.reduce((n,r)=>n+r.balance,0);
    if(!duplicateSafe||!restartVerified||preserved!==1||rechecked!==2||drafts.length!==1||
       draftPaise!==plan.paise||drafts[0].id===choice||final.done.find(x=>x.id===choice)?.decision!=='Settled')
      throw Error('Replay verification failed');
    response.after={draftPaise,rechecked,preserved,duplicateSafe,restartVerified,revision:final.revision,
      reports:final.done.map(({id,customer,decision,balance,paid,steps,guard,traceId})=>
        ({id,customer,decision,balance,paid,steps,guard,traceId}))};
    return response;
  }finally{
    db?.close();
    rmSync(folder,{recursive:true,force:true});
  }
}

export default async function handler(req,res) {
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.setHeader('Cache-Control','no-store');
  const send=(status,payload)=>{res.statusCode=status;res.end(JSON.stringify(payload))};
  if(req.method!=='GET')return send(405,{error:'Only the synthetic demonstration is available.'});
  const p=new URL(req.url,'https://example.invalid').searchParams;
  const seed=p.get('seed'),choice=p.get('choice')??undefined;
  if(!/^[1-9][0-9]{0,4}$/.test(seed) || [...p.keys()].some(k=>!['seed','choice'].includes(k)||p.getAll(k).length!==1)
    || (choice!==undefined&&!scenario(+seed).invoices.slice(0,2).some(x=>x.id===choice)))
    return send(400,{error:'Choose a demo seed from 1 to 99999 and a corresponding invoice.'});
  try{return send(200,await replay(+seed,choice))}
  catch{return send(500,{error:'Verification failed. No result was released.'})}
}
