const path=require('path')
global.alias=function(r){const root=path.resolve(__dirname,'..','src');const res=p=>p.startsWith('@/')?path.resolve(root,p.substring(1)):p;function a(p){return r(res(p))}for(const k in r)a[k]=r[k];return a}
const { Command, ArgumentParser } = require('../src/libs/command-manager.js')
const cmd=new Command({aliases:'ai chat',flags:[[['maxTokens','num_predict'],'<val>','m'],['temperature','<val>','t']],cm:{}})
const r=ArgumentParser.new('hi --num_predict 10 --maxTokens 20',cmd)
console.log('both ->', r.flags.maxtokens[0])
const r2=ArgumentParser.new('hi --maxTokens 20 --num_predict 10',cmd)
console.log('reversed ->', r2.flags.maxtokens[0])
