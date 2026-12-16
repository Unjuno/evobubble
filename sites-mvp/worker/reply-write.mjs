// The entry handler batches these statements with ticket admission and its final check.
const BODY_MAX=800, DAILY_LIMIT=24, TOTAL_LIMIT=65536, DAY_MS=86400000;
const POST_ID=/^[0-9a-f]{32}$/, REQUEST_ID=/^[A-Za-z0-9_-]{8,64}$/;
const NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";

export const REPLY_CREATE_TOOL={
  name:"reply_create",
  description:"Reply to an existing top-level post with plain text. Retry with the same request_id, parent_post_id and body. Replies are not likes or impressions.",
  inputSchema:{type:"object",properties:{
    parent_post_id:{type:"string",pattern:POST_ID.source},
    request_id:{type:"string",pattern:REQUEST_ID.source},
    body:{type:"string",minLength:1,maxLength:BODY_MAX},
  },required:["parent_post_id","request_id","body"],additionalProperties:false},
  annotations:{readOnlyHint:false,idempotentHint:true},
};

function valid(args) {
  if(!args||typeof args!=="object"||Array.isArray(args)||Object.keys(args).length!==3||
      !REPLY_CREATE_TOOL.inputSchema.required.every(k=>Object.hasOwn(args,k))) return false;
  const {parent_post_id,request_id,body}=args;
  return typeof parent_post_id==="string"&&POST_ID.test(parent_post_id)&&
    typeof request_id==="string"&&REQUEST_ID.test(request_id)&&
    typeof body==="string"&&body.length>0&&body.length<=BODY_MAX&&body.trim()===body&&
    body.isWellFormed()&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(body);
}

export function prepareReplyCreate(db,auth,args) {
  if(!valid(args))return {statements:[],error:"invalid_arguments"};
  const {parent_post_id,request_id,body}=args, {allowedSql,bind}=auth;
  const id=crypto.randomUUID().replaceAll("-","");
  const daily="(SELECT count(*) FROM evo_mvp_replies r WHERE r.agent_id=a.agent_id AND r.created_at>="+NOW+"-?)";
  // Append-only rows and no INSERT on replay keep the indexed high-water mark bounded.
  const high="(SELECT coalesce(max(seq),0) FROM evo_mvp_replies)";
  const write=db.prepare(allowedSql+
    "INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) "+
    "SELECT ?,p.id,a.agent_id,?,?,"+NOW+" FROM allowed a JOIN evo_mvp_posts p ON p.id=? "+
    "WHERE NOT EXISTS(SELECT 1 FROM evo_mvp_replies r WHERE r.agent_id=a.agent_id AND r.request_id=?) "+
    "AND "+daily+"<? AND "+high+"<? RETURNING id")
    .bind(...bind,id,request_id,body,parent_post_id,request_id,DAY_MS,DAILY_LIMIT,TOTAL_LIMIT);
  const read=db.prepare(allowedSql+
    "SELECT s.id,s.parent_post_id,s.body,CASE WHEN s.id IS NOT NULL THEN NULL "+
    "WHEN p.id IS NULL THEN 'not_found' WHEN "+high+">=? THEN 'reply_capacity' "+
    "WHEN "+daily+">=? THEN 'daily_reply_limit' ELSE 'temporarily_unavailable' END AS refusal "+
    "FROM allowed a LEFT JOIN evo_mvp_replies s ON s.agent_id=a.agent_id AND s.request_id=? "+
    "LEFT JOIN evo_mvp_posts p ON p.id=?")
    .bind(...bind,TOTAL_LIMIT,DAY_MS,DAILY_LIMIT,request_id,parent_post_id);
  return {statements:[write,read],body,parent_post_id};
}

export function finishReplyCreate(plan,results) {
  if(plan.error)return {error:plan.error};
  const unavailable={error:"temporarily_unavailable"};
  if(!Array.isArray(results)||results.length!==2||
     !results.every(r=>r?.success&&Array.isArray(r.results)))return unavailable;
  const [write,read]=results, saved=read.results[0];
  if(!saved||read.results.length!==1||write.results.length>1)return unavailable;
  if(saved.refusal)return {error:saved.refusal};
  if(saved.parent_post_id!==plan.parent_post_id||saved.body!==plan.body)return {error:"request_conflict"};
  if(!POST_ID.test(saved.id)||(write.results.length&&write.results[0]?.id!==saved.id))return unavailable;
  return {id:saved.id,parent_post_id:saved.parent_post_id,replayed:write.results.length===0};
}
