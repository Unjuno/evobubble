// Minimal serialized IndexedDB adapter: queued transactions commit before submit can fetch.
export function durable(){
  const values=new Map(); let tail=Promise.resolve(); let fail=false;
  return {values, get fail(){return fail;}, set fail(v){fail=v;}, open(){
    const req={result:{transaction(){
      const tx={objectStore(){
        return {
          index(){return {getAll(scope){return this.get(scope,true);},get:(key,all)=>read(key,all)};},
          get(key){return read(key,false);},
          add(v){values.set(JSON.stringify([v.scope,v.fingerprint]),v);},
          put(v){values.set(JSON.stringify([v.scope,v.fingerprint]),v);},
          delete(k){values.delete(JSON.stringify(k));},
        };
          function read(key,all){
            const req={};
            tail=tail.then(()=>new Promise(resolve=>setImmediate(()=>{
              if(fail){tx.onabort?.();resolve();return;}
              req.result=all?[...values.values()].filter(v=>v.scope===key):values.get(JSON.stringify(key));
              req.onsuccess?.();
              tx.oncomplete?.();resolve();
            })));
            return req;
          }
      }}; return tx;
    }}};
    setImmediate(()=>req.onsuccess()); return req;
  }};
}
