import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';

export function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a,b] = address.split('.').map(Number);
    return !(a===0 || a===10 || a===127 || a>=224 || (a===100 && b>=64 && b<=127) ||
      (a===169 && b===254) || (a===172 && b>=16 && b<=31) || (a===192 && [0,168].includes(b)) ||
      (a===198 && [18,19].includes(b)));
  }
  // Accept global unicast IPv6 only. Mapped IPv4 and local ranges cannot pass this check.
  return isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !address.toLowerCase().startsWith('2001:db8:');
}

export async function publicTarget(raw, resolve = lookup) {
  const url = new URL(raw);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && !['80','443'].includes(url.port))) throw Error('public_http_url_required');
  const host = url.hostname.replace(/^\[|\]$/g,'');
  const addresses = isIP(host) ? [{address:host,family:isIP(host)}] : await resolve(host,{all:true});
  if (!addresses.length || addresses.some(item=>!publicAddress(item.address))) throw Error('private_address_denied');
  return {url,address:addresses[0]};
}

export async function fetchPage(raw, dependencies = {}) {
  const resolve = dependencies.resolve ?? lookup;
  const request = dependencies.request ?? ((url, options, callback)=>(url.protocol==='https:'?httpsRequest:httpRequest)(url,options,callback));
  let current = raw;
  for (let redirects=0; redirects<=5; redirects++) {
    const {url,address} = await publicTarget(current, resolve);
    const response = await new Promise((resolveResponse,reject)=>{
      // Pin the validated address for this request, including TLS and every redirect.
      const req = request(url, {method:'GET',headers:{'user-agent':'KuberResearch/1.0','accept':'text/html,text/plain,application/json','accept-encoding':'identity'},
        lookup:(_host,options,callback)=>callback(null,options.all?[address]:address.address,address.family)}, res=>{
        const chunks=[]; let size=0;
        res.on('data',chunk=>{size+=chunk.length;if(size>2000000)req.destroy(Error('web_response_too_large'));else chunks.push(chunk);});
        res.on('error',reject);
        res.on('end',()=>resolveResponse({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));
      });
      req.setTimeout(15000,()=>req.destroy(Error('web_timeout')));
      req.on('error',reject); req.end();
    });
    if ([301,302,303,307,308].includes(response.status) && response.headers.location) {
      current = new URL(response.headers.location,url).href;
      continue;
    }
    const contentType = String(response.headers['content-type']??'');
    if (!/^(text\/|application\/(json|xml|xhtml))/i.test(contentType)) throw Error('web_content_type_unsupported');
    const links=[];
    for (const match of response.body.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
      try { const link=new URL(match[1].replaceAll('&amp;','&'),url);if(['https:','http:'].includes(link.protocol))links.push(link.href); } catch {}
      if(links.length>=100)break;
    }
    for(const match of response.body.matchAll(/<link>(https?:[^<]+)<\/link>/gi)){try{links.push(new URL(match[1].replaceAll('&amp;','&')).href);}catch{}}
    const title=/<title[^>]*>([\s\S]*?)<\/title>/i.exec(response.body)?.[1]??'';
    const text=response.body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
    return {url:url.href,status:response.status,title,text:text.slice(0,24000),links:[...new Set(links)],truncated:text.length>24000};
  }
  throw Error('web_redirect_limit');
}
