import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openLedger } from './pilot.mjs';
import { localReader } from './remittance.mjs';
import example from './example.json' with {type:'json'};

const ledger=openLedger(process.env.LEDGER_PATH || 'invoicepilot.sqlite',process.env.PILOT_LOCAL_MODEL==='1'?localReader:null);
const page=readFileSync(new URL('./index.html',import.meta.url));
const port=Number(process.env.PORT||4173);
const host='127.0.0.1:'+port;
http.createServer(async (req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
  const send=(code,value)=>{
    res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(value));
  };
  if(req.headers.host!==host || (req.headers.origin && req.headers.origin!=='http://'+host))
    return send(403,{error:'Local access only'});
  const post=req.method==='POST';
  if(post && req.headers['content-type']!=='application/json') return send(415,{error:'Expected JSON'});
  try {
    if(req.method==='GET' && req.url==='/'){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      return res.end(page);
    }
    if(req.method==='GET' && req.url==='/favicon.ico'){res.writeHead(204);return res.end()}
    if(req.method==='GET' && req.url==='/example') return send(200,example);
    const event=/^\/batches\/([0-9a-f-]{36})\/(receipts|resolve)$/.exec(req.url);
    if(post && (req.url==='/batches'||event)){
      let body='';
      req.setEncoding('utf8');
      for await(const chunk of req){
        body+=chunk;
        if(body.length>400000) return send(413,{error:'Ledger is too large'});
      }
      if(event?.[2]==='resolve') return send(200,ledger.resolve(event[1],JSON.parse(body)));
      if(event) return send(200,ledger.recordReceipt(event[1],JSON.parse(body)));
      return send(201,ledger.state(ledger.create(JSON.parse(body))));
    }
    const route=/^\/batches\/([0-9a-f-]{36})(\/step)?$/.exec(req.url);
    if(route && !route[2] && req.method==='GET') return send(200,ledger.state(route[1]));
    if(route && route[2] && post) return send(200,await ledger.step(route[1]));
    send(404,{error:'Route not found'});
  } catch(e) {
    send(400,{error:e instanceof SyntaxError?'Check your JSON syntax.':e.message});
  }
}).listen(port,'127.0.0.1',()=>console.log('InvoicePilot at http://'+host));
