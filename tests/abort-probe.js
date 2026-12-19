const path=require('path')
const http=require('http')
global.alias = function(r){ const root=path.resolve(__dirname,'..','src'); const res=p=>p.startsWith('@/')?path.join(root,p.substring(1)):p; function a(p){return r(res(p))} for(const k in r)a[k]=r[k]; return a }
const {OpenAIStreamAdapter}=require('../src/libs/openai-stream.js')
const {OpenAI}=require('openai')
const srv=http.createServer((req,res)=>{ res.writeHead(200,{'content-type':'text/event-stream'}); let n=0; const t=setInterval(()=>{ n++; if(n>50){clearInterval(t);res.end();return} res.write('data: '+JSON.stringify({choices:[{delta:{content:'x'+n}}]})+'\n\n') },20); res.on('close',()=>{console.log('server close at',n); clearInterval(t)}) })
srv.listen(0,'127.0.0.1',async()=>{
  const port=srv.address().port
  const client=new OpenAI({apiKey:'k',baseURL:`http://127.0.0.1:${port}/v1`,maxRetries:0})
  const stream=await client.chat.completions.create({model:'m',messages:[{role:'user',content:'x'}],stream:true})
  const ad=new OpenAIStreamAdapter(stream,{})
  let seen=0
  for await(const p of ad){ seen++; console.log('part',seen,p.message.content); if(seen===2) ad.abort() }
  console.log('seen',seen)
  srv.close()
})
