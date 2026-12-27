/** Public web access runs separately from candidate code and application credentials. */
import {createServer} from 'node:http';
import {verify} from './common.mjs';
import {fetchPage} from './web-access.mjs';
const secret=process.env.CODING_EXECUTOR_SECRET;
if(!secret||secret.length<32)throw Error('web_secret_missing');
createServer(async(req,res)=>{
  const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  if(req.url==='/healthz'&&req.method==='GET')return reply(200,{status:'ok'});
  try {
    let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)return reply(413,{error:'body_limit'});}
    if(!verify(secret,req.headers['x-kuber-coding'],req.method,req.url,raw))return reply(401,{error:'unauthenticated'});
    if(req.method!=='POST'||!['/fetch','/search'].includes(req.url))return reply(404,{error:'not_found'});
    const input=JSON.parse(raw);
    if(req.url==='/search'&&(typeof input.query!=='string'||!input.query.trim()||input.query.length>1000))return reply(400,{error:'invalid_query'});
    if(req.url==='/fetch'&&(typeof input.url!=='string'||input.url.length>4000))return reply(400,{error:'invalid_url'});
    const url=req.url==='/search'?'https://html.duckduckgo.com/html/?q='+encodeURIComponent(input.query):input.url;
    let page=await fetchPage(url);
    if(req.url==='/search'&&(page.status!==200||/anomaly|captcha|verify you are human/i.test(page.text))){
      page=await fetchPage('https://www.bing.com/search?format=rss&q='+encodeURIComponent(input.query));
    }
    if(req.url==='/search'&&page.status!==200)return reply(503,{error:'public_search_unavailable',status:page.status});
    reply(200,page);
  } catch(error){reply(422,{error:String(error.message).slice(0,300)});}
}).listen(8091,'0.0.0.0');
