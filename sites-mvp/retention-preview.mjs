// Offline planning only. This module has no database, export, or delete interface.
const DAY=86_400_000;
export function previewRetention({now, oldestResumableCut, coverageComplete, rows}) {
  if (!Number.isSafeInteger(now) || now < 7*DAY ||
      (oldestResumableCut!==null && (!Number.isSafeInteger(oldestResumableCut) ||
       oldestResumableCut>now || oldestResumableCut<now-2*DAY)) || !Array.isArray(rows))
    throw new TypeError('Invalid retention snapshot');
  // Five days is a proposal, not an expiry rule: two 48-hour windows plus one day of margin.
  const replyCut=Math.min(now-5*DAY,(oldestResumableCut??now)-2*DAY);
  const totals={held:{rows:0,bytes:0},review:{rows:0,bytes:0},derived:{rows:0,bytes:0}};
  for(const row of rows) {
    if(!row || !Number.isSafeInteger(row.at) || row.at<0 || row.at>now ||
      !Number.isSafeInteger(row.bytes) || row.bytes<0)
      throw new TypeError('Invalid retention metadata');
    let key='held';
    if(coverageComplete===true && row.pinned===false) {
      if(row.kind==='derived' && row.terminal===true && row.rebuildable===true) key='derived';
      if(row.kind==='ordinary_reply' && row.at<replyCut &&
        row.referenced===false && row.replayProtected===true) key='review';
    }
    const bucket=totals[key];
    bucket.rows++;
    bucket.bytes+=row.bytes;
    if(!Number.isSafeInteger(bucket.bytes)) throw new RangeError('Byte total overflow');
  }
  return totals;
}
