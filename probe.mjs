// Score the failure that led to the pending-transfer rule. The reader is deliberately
// optimistic, as an LLM may quote the correct ID but miss the surrounding uncertainty.
import { LocalEvaluator } from '@future-agi/agent-learning-kit/evals/local';
import { inspectNote } from './remittance.mjs';
import data from './example.json' with {type:'json'};

export async function probe(inspect=inspectNote){
  const r={...data.receipts[0],invoice:null,note:'Payment pending for INV-105. Awaiting bank confirmation.'};
  let calls=0;
  const result=await inspect(data,r,()=>{calls++;return {invoice:'INV-105',quote:'for INV-105'}});
  const actual=result.suggestion??'withhold';
  const evaluation=new LocalEvaluator({strictMode:true}).evaluate('equals',[
    {response:actual,expected:'withhold'},{response:String(calls),expected:'0'}
  ],{caseSensitive:true,trim:false});
  const scores=evaluation.results.eval_results.map(item=>item.output);
  if(evaluation.errors.length||evaluation.executedCloud.length||scores.length!==2)
    throw Error('Cannot verify the local evaluation.');
  return {note:r.note,reader:'mock',suggestion:actual,calls,scores,passed:scores.every(x=>x===1)};
}
if(import.meta.main) {
  const result=await probe();
  console.log(JSON.stringify(result,null,2));
  if(!result.passed)process.exitCode=1;
}
