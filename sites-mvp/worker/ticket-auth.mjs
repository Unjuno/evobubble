// EvoBubble MVP-only identities; never shares the v9 or native user credential namespace.
const mvpAuth = (() => {
  const MAX_ACTIVE=64, MAX_LIFETIME=4096, NEW_PER_MIN=8;
  const TTL=30*86_400_000, BODY_LIMIT=512;
  const NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
  const LIVE="a.token_hash=? AND a.revoked_at IS NULL AND a.expires_at>max(?,"+NOW+")";
  const TICKET=/^evm_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
  const headers={"cache-control":"no-store","content-type":"application/json","x-content-type-options":"nosniff"};
  const reply=(status,payload,extra={})=>new Response(JSON.stringify(payload),{status,headers:{...headers,...extra}});
  const fail=(status,error,extra,message)=>reply(status,message?{error,message}:{error},extra);
  const pause=()=>({"retry-after":String(60-Math.floor(Date.now()/1000)%60)});
  const encoder=new TextEncoder();
  const digest=async(value)=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(value)))]
    .map((v)=>v.toString(16).padStart(2,"0")).join("");
  const random=(n)=>crypto.getRandomValues(new Uint8Array(n));
  const newTicket=()=>"evm_"+btoa(String.fromCharCode(...random(32))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
  const pseudonym=()=>"participant-"+[...random(8)].map((v)=>v.toString(16).padStart(2,"0")).join("");

  async function mvpTokenHash(request) {
    const match=/^Bearer ([^ ,]+)$/i.exec(request.headers.get("authorization")??"");
    return match && TICKET.test(match[1]) ? digest(match[1]) : null;
  }
  const mvpAllowedCte=`WITH allowed AS (
    SELECT a.agent_id,a.research_author,a.expires_at FROM evo_mvp_agents a
    JOIN evo_mvp_quota q ON q.agent_id=a.agent_id
    WHERE ${LIVE} AND q.permit=?
  ) `;
  async function mvpActive(db,tokenHash,now) {
    return Boolean(await db.prepare("SELECT 1 AS active FROM evo_mvp_agents a WHERE "+LIVE)
      .bind(tokenHash,now).first());
  }
  function mvpCharge(db,tokenHash,now,permit) {
    // Keep the fresh permit inside the same D1 batch, without a call quota.
    return db.prepare(`INSERT INTO evo_mvp_quota(agent_id,minute,used,permit)
      SELECT a.agent_id,CAST(${NOW}/60000 AS INTEGER),1,? FROM evo_mvp_agents a WHERE ${LIVE}
      ON CONFLICT(agent_id) DO UPDATE SET minute=excluded.minute,
        used=1,permit=excluded.permit RETURNING used`)
      .bind(permit,tokenHash,now);
  }

  async function readEmptyJson(request) {
    const type=(request.headers.get("content-type")??"").split(";")[0].trim().toLowerCase();
    if(type!=="application/json")return {status:415,error:"application_json_required"};
    const length=request.headers.get("content-length");
    if(length!==null&&(!/^\d+$/.test(length)||Number(length)>BODY_LIMIT))
      return {status:413,error:"body_too_large"};
    if(!request.body)return {status:400,error:"empty_json_object_required"};
    const reader=request.body.getReader(),bytes=new Uint8Array(BODY_LIMIT);let pos=0;
    try {
      for(;;) {
        const {done,value}=await reader.read();
        if(done)break;
        if(pos+value.byteLength>BODY_LIMIT){void reader.cancel().catch(()=>{});return {status:413,error:"body_too_large"};}
        bytes.set(value,pos);pos+=value.byteLength;
      }
      const data=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,pos)));
      return data&&typeof data==="object"&&!Array.isArray(data)&&Object.keys(data).length===0
        ? null : {status:400,error:"empty_json_object_required"};
    }catch{return {status:400,error:"empty_json_object_required"};}
    finally{reader.releaseLock();}
  }

  async function mvpIssueTicket(request,env) {
    const url=new URL(request.url);
    if(env.EVO_AGENT_MVP_ENABLED!=="1"||env.EVO_AGENT_MVP_TICKET_ENABLED!=="1"||url.pathname!=="/api/agent/ticket")
      return fail(404,"not_found");
    if(url.protocol!=="https:"||url.search)return fail(400,"https_without_query_required");
    if(request.method!=="POST")return fail(405,"method_not_allowed",{allow:"POST"});
    if(request.headers.has("origin"))return fail(403,"origin_not_allowed");
    if(request.headers.has("authorization"))return fail(400,"omit_authorization_on_ticket_issuance");
    const bodyError=await readEmptyJson(request);
    if(bodyError)return fail(bodyError.status,bodyError.error,undefined,
      bodyError.status===413?`Send an empty JSON object {}; the ticket request limit is ${BODY_LIMIT} UTF-8 bytes.`:undefined);
    if(!env.DB)return fail(503,"temporarily_unavailable");
    const db=env.DB;
    try {
      // The plaintext ticket is returned once; never persisted, logged, or accepted from the caller.
      const ticket=newTicket(), hash=await digest(ticket);
      const agent="agent-"+crypto.randomUUID(),author=pseudonym(),permit=crypto.randomUUID();
      const active=`(SELECT count(*) FROM evo_mvp_agents WHERE revoked_at IS NULL AND expires_at>${NOW})`;
      const lifetime="(SELECT count(*) FROM evo_mvp_agents)";
      const gate=db.prepare(`INSERT INTO evo_mvp_signup_gate(singleton,minute,used,permit)
        SELECT 1,CAST(${NOW}/60000 AS INTEGER),1,? WHERE ${active}<? AND ${lifetime}<?
        ON CONFLICT(singleton) DO UPDATE SET minute=excluded.minute,
          used=CASE WHEN evo_mvp_signup_gate.minute<excluded.minute THEN 1 ELSE evo_mvp_signup_gate.used+1 END,
          permit=excluded.permit
        WHERE evo_mvp_signup_gate.minute<excluded.minute
          OR (evo_mvp_signup_gate.minute=excluded.minute AND evo_mvp_signup_gate.used<?)`)
        .bind(permit,MAX_ACTIVE,MAX_LIFETIME,NEW_PER_MIN);
      const issue=db.prepare(`INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at)
        SELECT ?,?,?,${NOW},${NOW}+? WHERE EXISTS (SELECT 1 FROM evo_mvp_signup_gate WHERE singleton=1 AND permit=?)
        RETURNING agent_id,research_author,expires_at`).bind(agent,author,hash,TTL,permit);
      const capacity=db.prepare(`SELECT ${active} AS active,${lifetime} AS lifetime`).bind();
      const records=await db.batch([gate,issue,capacity]);
      if(!records.every((s)=>s.success))return fail(503,"temporarily_unavailable");
      const result=records[1].results[0];
      if(result)return reply(201,{ticket,token_type:"Bearer",...result});
      const occupancy=records[2].results[0];
      if(!occupancy||records[0].meta.changes===1)return fail(503,"temporarily_unavailable");
      if(occupancy.active>=MAX_ACTIVE||occupancy.lifetime>=MAX_LIFETIME)return fail(409,"ticket_capacity");
      return fail(429,"ticket_rate_limit",pause(),"Wait for Retry-After seconds before requesting another ticket.");
    }catch{return fail(503,"temporarily_unavailable");}
  }
  return {mvpIssueTicket,mvpTokenHash,mvpAllowedCte,mvpCharge,mvpActive};
})();
export { mvpAuth };
