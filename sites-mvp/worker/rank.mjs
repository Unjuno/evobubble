import { MVP_CAPACITY } from './capacity.mjs';

// EvoBubble research-board feed. Pure deterministic lexical ranking.
// Inputs are trusted per-principal data loaded in one authorized DB snapshot.
// Returns the original authorized post rows, never private profile or scores.
export const RANK_LIMITS=Object.freeze({likes:48,impressions:48,page:20});
const BODY_CHARS=4096,MAX_TERMS=96;
const LIKE_WEIGHT=12,IMPRESS_CAP=3,LIKE_CAP=36;
const WINDOW_SIZE=MVP_CAPACITY.feedCandidates, HALF_LIFE_MS=48*3_600_000;
const WORDS=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}\p{M}]+/gu;
const CJK=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const STOP=new Set('about also and are been but for from had has have how into its just not our she than that the their then there these they this those too was were what when where which who will with would you your'.split(' '));
const stringId=x=>typeof x==='string'?x:(Number.isSafeInteger(x)?String(x):'');
const int=x=>Number.isSafeInteger(x)?x:0;
const lexical=(a,b)=>a<b?-1:a>b?1:0;
const seq=p=>int(p.seq)||int(p.id);
const recent=(a,b)=>int(b.created_at)-int(a.created_at)||seq(b)-seq(a)||lexical(stringId(a.id),stringId(b.id));
const signalRecent=(a,b)=>int(b.created_at)-int(a.created_at)||lexical(stringId(a.post_id),stringId(b.post_id))
  ||lexical(stringId(a.body),stringId(b.body));
function terms(body){
  if(typeof body!=='string')return [];
  const out=new Set();
  const sample=body.slice(0,BODY_CHARS).normalize('NFKC').toLowerCase();
  // Repeated words cannot add terms; process each token at its first position only.
  for(const raw of new Set(sample.match(WORDS)||[])){
    if(CJK.test(raw)){
      // Unicode script segmentation without dictionaries or remote models.
      for(const run of raw.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu)||[]){
        if(CJK.test(run)){
          const chars=[...run];
          if(chars.length===1)out.add('c:'+chars[0]);
          for(let i=0;i+1<chars.length && out.size<MAX_TERMS;i++)out.add('c:'+chars[i]+chars[i+1]);
        }else if(run.length>=2 && run.length<=48 && !STOP.has(run))out.add('w:'+run);
        if(out.size>=MAX_TERMS)break;
      }
    }else if(raw.length>=2 && raw.length<=48 && !STOP.has(raw)){
      out.add('w:'+raw);
    }
    if(out.size>=MAX_TERMS)break;
  }
  return [...out];
}
function distinctSignals(rows, viewer, max){
  const found=new Map();
  // The Worker must bound the query; slicing protects the scorer if a looser
  // caller is later supplied. Tags with a different actor are ignored.
  for(const row of (rows||[]).slice(0,max*2).filter(Boolean).sort(signalRecent)){
    if(row.actor_id!=null && (!viewer || stringId(row.actor_id)!==viewer))continue;
    const id=stringId(row.post_id);
    if(!id||found.has(id))continue;
    found.set(id,row);
    if(found.size===max)break;
  }
  return found;
}
export function rankFeed({posts=[],likes=[],impressions=[],viewerId,limit=10,asOf,windowMode=false}={}){
  const page=Number.isSafeInteger(limit)?Math.max(0,Math.min(windowMode===true?WINDOW_SIZE:RANK_LIMITS.page,limit)):10;
  const byId=new Map();
  for(const post of posts.filter(Boolean).sort(recent)){
    const id=stringId(post.id);
    if(!id||byId.has(id))continue;
    byId.set(id,post);
  }
  const newest=windowMode===true?[...byId.values()].slice(0,WINDOW_SIZE):[...byId.values()];
  if(page===0 || newest.length===0)return [];
  const viewer=stringId(viewerId);
  const seen=distinctSignals(impressions,viewer,RANK_LIMITS.impressions);
  const loved=distinctSignals(likes,viewer,RANK_LIMITS.likes);
  const strong=new Map(),weak=new Map();
  function use(rows,weights,step,cap,exclude){
    for(const [id,e] of rows){
      if(exclude?.has(id))continue;
      const body=typeof e.body==='string'?e.body:byId.get(id)?.body;
      for(const t of terms(body))weights.set(t,Math.min(cap,(weights.get(t)||0)+step));
    }
  }
  use(loved,strong,LIKE_WEIGHT,LIKE_CAP);
  use(seen,weak,1,IMPRESS_CAP,loved);
  // Cold start does not invent interests or use global popularity.
  if(!strong.size&&!weak.size)return newest.slice(0,page);

  const candidates=newest.map(post=>{
    const id=stringId(post.id), active=terms(post.body);
    let total=0;
    for(const t of active)total+=(strong.get(t)||0)+(weak.get(t)||0);
    // Shrink extremely short matches, normalize length, and gently demote
    // already-seen or already-liked IDs without excluding them altogether.
    const age=windowMode===true && Number.isSafeInteger(asOf) && asOf>=0 &&
      Number.isSafeInteger(post.created_at) && post.created_at>=0
      ? Math.max(0,asOf-post.created_at) : 0;
    const fit=Math.floor(1000*total/(8+active.length)*2**(-age/HALF_LIFE_MS));
    const novelty=loved.has(id)?1200:seen.has(id)?500:0;
    return {post,fit,score:fit-novelty,unseen:novelty===0};
  });
  const personalized=[...candidates].sort((a,b)=>b.score-a.score||recent(a.post,b.post));
  // At most one new, low-overlap post each four slots. Newest wins its ties.
  // Keep rank 1 personalized; omit a discovery slot when there is no unseen item.
  const discovery=candidates.filter(c=>c.unseen).sort((a,b)=>a.fit-b.fit||recent(a.post,b.post));
  const used=new Set(),out=[];
  let prefer=0,explore=0;
  const take=(queue,index)=>{
    while(index<queue.length&&used.has(stringId(queue[index].post.id)))index++;
    return [queue[index],index+1];
  };
  for(let pos=0;pos<page&&pos<candidates.length;pos++){
    let row;
    if((pos+1)%4===0)[row,explore]=take(discovery,explore);
    if(!row)[row,prefer]=take(personalized,prefer);
    if(!row)break;
    used.add(stringId(row.post.id));
    out.push(row.post);
  }
  return out;
}
